/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { LlmProxy } from '@kbn/ftr-llm-proxy';
import type { ToolingLog } from '@kbn/tooling-log';
import type { EsClient } from '@kbn/scout-security';
import { startScriptedModel, type ScriptedModel } from '@kbn/alertzero-journey-harness';

const REPORTS_INDEX = '.kibana-threat-reports';

/** Documentation-range address the malicious report names. */
export const HUNT_IOC_IP = '203.0.113.77';
const BENIGN_IP = '198.51.100.20';

export interface HuntSeed {
  reportId: string;
  dataStream: string;
  hostName: string;
}

export const huntSeedNames = (suffix: string): HuntSeed => ({
  reportId: `scout-j3-${suffix}`,
  dataStream: `logs-scout_j3.n${suffix.replace(/\W/g, '')}-default`,
  hostName: `scout-j3-host-${suffix}`,
});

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
  await esClient.index({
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
  });
  await esClient.index({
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
  });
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
 * recommendations) by the properties of its forced tool. `invalidExtraction` returns a
 * behavior extraction that violates the schema.
 */
export const startHuntModel = ({
  proxy,
  log,
  invalidExtraction = false,
}: {
  proxy: LlmProxy;
  log: ToolingLog;
  invalidExtraction?: boolean;
}): ScriptedModel & { answeredSchemas: string[] } => {
  const answeredSchemas: string[] = [];
  const answer = (properties: readonly string[]): Record<string, unknown> | undefined => {
    const key = ['candidates', 'datasets', 'recommendations'].find((name) =>
      properties.includes(name)
    );
    if (!key) {
      return undefined;
    }
    answeredSchemas.push(key);
    return { [key]: key === 'candidates' && invalidExtraction ? 'not a list' : [] };
  };
  const model = startScriptedModel({
    proxy,
    log,
    pickStructuredAnswer: answer,
    pickForcedToolArgs: (toolName, body) => {
      const parameters = body.tools?.find(({ function: fn }) => fn.name === toolName)?.function
        .parameters as { properties?: Record<string, unknown> } | undefined;
      return answer(Object.keys(parameters?.properties ?? {}));
    },
  });
  return { ...model, answeredSchemas };
};
