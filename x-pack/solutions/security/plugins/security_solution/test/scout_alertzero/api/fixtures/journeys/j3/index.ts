/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { LlmProxy } from '@kbn/ftr-llm-proxy';
import type { ToolingLog } from '@kbn/tooling-log';
import type { EsClient } from '@kbn/scout-security';
import {
  expectStatus,
  poll,
  startScriptedModel,
  PUBLIC_API_HEADERS,
  type ScriptedModel,
  type SpaceArgs,
} from '@kbn/alertzero-journey-harness';

const REPORTS_INDEX = '.kibana-threat-reports';

/** Documentation-range address the malicious report names. */
export const HUNT_IOC_IP = '203.0.113.77';
const BENIGN_IP = '198.51.100.20';

/** What the scripted model writes as the Investigation summary. */
export const WRITTEN_SUMMARY = 'The hunt found the reported command and control address.';
/** Forced tool of the `alertzero.investigation.summarize` step. */
export const SUMMARY_TOOL = 'investigation_summary';
/** Recorded in `answeredSchemas` when the behavior extraction got the schema-violating reply. */
export const INVALID_EXTRACTION = 'invalid candidates';
const SUMMARY_WORKFLOW_ID = 'system-alertzero-investigation-summary';
const SUMMARY_WAIT_TIMEOUT_MS = 180_000;
/** The first write to a fresh stack can outlast the client's default request timeout. */
const SEED_REQUEST = { requestTimeout: 120_000 };

export interface HuntSeed {
  reportId: string;
  dataset: string;
  dataStream: string;
  hostName: string;
}

export const huntSeedNames = (suffix: string): HuntSeed => {
  const dataset = `scout_j3.n${suffix.replace(/\W/g, '')}`;
  return {
    reportId: `scout-j3-${suffix}`,
    dataset,
    dataStream: `logs-${dataset}-default`,
    hostName: `scout-j3-host-${suffix}`,
  };
};

/** Seeds one space-scoped report and one telemetry event that does or does not match its IOC. */
export const seedHunt = async ({
  esClient,
  spaceId,
  seed: { reportId, dataStream, hostName },
  malicious,
}: {
  esClient: EsClient;
  spaceId: string;
  seed: HuntSeed;
  malicious: boolean;
}): Promise<void> => {
  const now = new Date().toISOString();
  await esClient.index(
    {
      index: dataStream,
      op_type: 'create',
      refresh: true,
      document: {
        '@timestamp': now,
        message: 'outbound connection',
        host: { name: hostName },
        source: { ip: '10.0.0.5' },
        destination: { ip: malicious ? HUNT_IOC_IP : BENIGN_IP },
      },
    },
    SEED_REQUEST
  );
  await esClient.index(
    {
      index: REPORTS_INDEX,
      id: reportId,
      refresh: true,
      document: {
        '@timestamp': now,
        space_id: spaceId,
        source: { name: reportId },
        content: {
          title: `Scout command and control campaign ${reportId}`,
          body_text: `Hosts infected by this implant beacon to the command and control server ${HUNT_IOC_IP}.`,
          published_at: now,
        },
        severity: { level: 'high' },
        lineage: { extraction_method: 'scout_seed' },
        extracted: { relevance: 0.9, iocs: [{ type: 'ip', value: HUNT_IOC_IP }] },
      },
    },
    SEED_REQUEST
  );
};

/** The space's evidence element on the seeded report, if a hunt recorded one. */
export const readReportEvidence = async ({
  esClient,
  spaceId,
  reportId,
}: {
  esClient: EsClient;
  spaceId: string;
  reportId: string;
}): Promise<{ last_hunted_at?: string } | undefined> => {
  const response = await esClient.search<{
    evidence?: Array<{ space_id: string; last_hunted_at?: string }>;
  }>({ index: REPORTS_INDEX, query: { ids: { values: [reportId] } } });
  return response.hits.hits[0]?._source?.evidence?.find(({ space_id: id }) => id === spaceId);
};

export const cleanUpHunt = async ({
  esClient,
  seed: { reportId, dataStream },
}: {
  esClient: EsClient;
  seed: HuntSeed;
}): Promise<void> => {
  await esClient.deleteByQuery({
    index: REPORTS_INDEX,
    query: { ids: { values: [reportId] } },
    refresh: true,
    conflicts: 'proceed',
  });
  await esClient.indices.deleteDataStream({ name: dataStream }, { ignore: [404] });
};

/**
 * Answers every structured model call a hunt makes (dataset match, behavior extraction,
 * recommendations) by the properties of its forced tool. With `invalidExtraction`, the dataset
 * match picks that dataset, so the hunt extracts behaviors even without an indicator hit, and
 * the extraction violates the schema.
 */
export const startHuntModel = ({
  proxy,
  log,
  invalidExtraction,
}: {
  proxy: LlmProxy;
  log: ToolingLog;
  invalidExtraction?: { dataset: string };
}): ScriptedModel & { answeredSchemas: string[] } => {
  const answeredSchemas: string[] = [];
  const answer = (properties: readonly string[]): Record<string, unknown> | undefined => {
    const key = ['candidates', 'datasets', 'recommendations'].find((name) =>
      properties.includes(name)
    );
    if (!key) {
      return undefined;
    }
    if (key === 'candidates' && invalidExtraction) {
      answeredSchemas.push(INVALID_EXTRACTION);
      return { candidates: 'not a list' };
    }
    answeredSchemas.push(key);
    return {
      [key]:
        key === 'datasets' && invalidExtraction
          ? [{ dataset: invalidExtraction.dataset, confidence: 1 }]
          : [],
    };
  };
  const model = startScriptedModel({
    proxy,
    log,
    pickStructuredAnswer: answer,
    pickForcedToolArgs: (toolName, body) => {
      if (toolName === SUMMARY_TOOL) {
        return { summary: WRITTEN_SUMMARY };
      }
      const parameters = body.tools?.find(({ function: fn }) => fn.name === toolName)?.function
        .parameters as { properties?: Record<string, unknown> } | undefined;
      return answer(Object.keys(parameters?.properties ?? {}));
    },
  });
  return { ...model, answeredSchemas };
};

interface Investigation {
  metadata?: Record<string, unknown>;
  attachments?: Array<{ type: string }>;
}

export const readInvestigation = async (
  space: SpaceArgs,
  conversationId: string
): Promise<Investigation> => {
  const response = await space.apiClient.get<Investigation>(
    `/s/${space.spaceId}/api/agent_builder/conversations/${conversationId}`,
    { headers: { ...space.headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
  );
  expectStatus(`Read Investigation ${conversationId}`, response);
  return response.body;
};

/**
 * `investigation_summary` starts from `ai.conversation.updated`, outside the journey's chain, and
 * calls the model. Waits until all its runs in the space have ended and one was not cancelled by
 * a newer event, and returns the statuses of those.
 */
export const waitForSummaryRuns = async (space: SpaceArgs): Promise<string[]> =>
  poll(
    `the runs of ${SUMMARY_WORKFLOW_ID} to end`,
    async () => {
      const response = await space.apiClient.get<{ results?: Array<{ status: string }> }>(
        `/s/${space.spaceId}/api/workflows/workflow/${SUMMARY_WORKFLOW_ID}/executions`,
        { headers: { ...space.headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
      );
      if (response.statusCode === 404 || response.statusCode >= 500) {
        return undefined;
      }
      expectStatus(`List the runs of ${SUMMARY_WORKFLOW_ID}`, response);
      const statuses = (response.body.results ?? []).map(({ status }) => status);
      const ended = statuses.every((status) =>
        ['completed', 'failed', 'cancelled', 'timed_out', 'skipped'].includes(status)
      );
      const kept = statuses.filter((status) => status !== 'cancelled');
      return ended && kept.length > 0 ? kept : undefined;
    },
    { timeoutMs: SUMMARY_WAIT_TIMEOUT_MS }
  );
