/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { expect } from '@kbn/scout-security/api';
import type { EsClient } from '@kbn/scout-security';
import type { ExecutionStatus, WorkflowExecutionDto } from '@kbn/workflows';
import {
  expectStatus,
  INTERNAL_V1_HEADERS,
  isTerminalRunStatus,
  pinModelToEndpoint,
  PUBLIC_API_HEADERS,
  type SpaceArgs,
} from '@kbn/alertzero-journey-harness';
import {
  ALERTZERO_BALANCED_INFERENCE_FEATURE_ID,
  SYSTEM_SECURITY_WORKER_FORENSICS_ENDPOINT_ANALYSIS_ID,
} from '@kbn/alertzero-common';
import { spaceUrl } from '../../helpers';
import type { SeededEndpoints } from './scripted_replies';
import { FORENSICS_AI_INDEX_ID, KI_TYPE, PROXY_CONNECTOR_NAME } from './constants';

/** The worker this journey starts. */
export const WORKER_ID = SYSTEM_SECURITY_WORKER_FORENSICS_ENDPOINT_ANALYSIS_ID;

const ATTACK_DISCOVERY_WORKFLOWS_SETTING = 'securitySolution:enableAttackDiscoveryWorkflows';
// The worker's `context-engine.updateKi` step is refused while the space has Context Engine off.
const CONTEXT_ENGINE_SETTING = 'contextEngine:enabled';
const AGENT_BUILDER_API_VERSION = '2023-10-31';
const ELSER_INFERENCE_ID = '.elser-2-elasticsearch';
const SEED_REQUEST_TIMEOUT_MS = 90_000;

export const PROXY_FEATURE_IDS: readonly string[] = [
  ALERTZERO_BALANCED_INFERENCE_FEATURE_ID,
  'alertzero_frontier',
  'alertzero_template_models',
];

export const INVESTIGATED_HOST = 'j2b-investigated';
export const OTHER_HOST = 'j2b-other';

/** A handed-off Investigation with one Attack Discovery on the investigated host. */
export interface SeededHandoff {
  investigationId: string;
  attackDiscoveryId: string;
  attackDiscoveryAlertId: string;
  endpoints: SeededEndpoints;
}

const attackDiscoveryAlertsIndex = (spaceId: string) =>
  `.alerts-security.attack.discovery.alerts-${spaceId}`;
const detectionAlertsIndex = (spaceId: string) => `.alerts-security.alerts-${spaceId}`;
const kiIndex = () => `ai-index-idx-${FORENSICS_AI_INDEX_ID}`;
const telemetryIndex = 'logs-endpoint.events.process-default';

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

const indexDocuments = async (
  esClient: EsClient,
  index: string,
  documents: ReadonlyArray<{ id: string; source: Record<string, unknown> }>
): Promise<void> => {
  if (documents.length === 0) {
    return;
  }
  const bulk = await esClient.bulk(
    {
      refresh: 'wait_for',
      operations: documents.flatMap(({ id, source }) => [
        { create: { _index: index, _id: id } },
        source,
      ]),
    },
    { requestTimeout: SEED_REQUEST_TIMEOUT_MS }
  );
  // A conflict is the transport's own retry of a create that already landed: ids are per run.
  const failed = bulk.items.filter((item) => item.create?.error && item.create.status !== 409);
  expect(failed, `seeding ${index}`).toStrictEqual([]);
};

/**
 * Waits until the inference endpoint behind the indicator index's `semantic_text` fields answers:
 * on a fresh cluster the model is still downloading, and seeding the indicator fails.
 */
export const waitForSemanticInference = async (
  esClient: EsClient,
  { timeoutMs }: { timeoutMs: number }
): Promise<void> => {
  await waitFor(
    'the ELSER inference endpoint to answer',
    async () => {
      try {
        await esClient.inference.inference(
          { inference_id: ELSER_INFERENCE_ID, input: 'warm up' },
          { requestTimeout: SEED_REQUEST_TIMEOUT_MS }
        );
        return true;
      } catch {
        return undefined;
      }
    },
    { timeoutMs, intervalMs: 5_000 }
  );
};

const createInvestigation = async (space: SpaceArgs): Promise<string> => {
  const created = await space.apiClient.post<{ id: string }>(
    spaceUrl('api/agent_builder/conversations', space.spaceId),
    {
      headers: {
        ...space.headers,
        'kbn-xsrf': 'true',
        'elastic-api-version': AGENT_BUILDER_API_VERSION,
      },
      responseType: 'json',
      body: {
        title: 'J2b seeded investigation',
        template_id: 'investigation',
        access_control: { access_mode: 'public' },
        metadata: { status: 'open' },
      },
    }
  );
  expectStatus('Create the Investigation', created);
  return created.body.id;
};

/**
 * Creates a space's security alerts index as the alerting framework does on its first alert: a
 * backing index behind the space alias, mapped from the template Kibana installs at start. Writing
 * to the bare alias name would auto-create an index that maps `host.name` as text, which the
 * worker's host aggregation is refused on.
 */
const createAlertsIndex = async (
  esClient: EsClient,
  aliasOfSpace: (spaceId: string) => string,
  spaceId: string
): Promise<void> => {
  const internalName = (id: string) => `.internal${aliasOfSpace(id)}-000001`;
  const template = await waitFor(
    `the index template of ${aliasOfSpace(spaceId)}`,
    async () => {
      const simulated = await esClient.indices.simulateIndexTemplate({
        name: internalName('default'),
      });
      return simulated.template.mappings?.properties?.kibana ? simulated.template : undefined;
    },
    { timeoutMs: SEED_REQUEST_TIMEOUT_MS }
  );
  await esClient.indices.create({
    index: internalName(spaceId),
    aliases: { [aliasOfSpace(spaceId)]: { is_write_index: true, is_hidden: true } },
    settings: { hidden: true, mapping: template.settings?.index?.mapping },
    mappings: template.mappings,
  });
};

/**
 * Seeds the state `action_handoff_to_forensics` leaves: an open Investigation, an Attack
 * Discovery alert on one host with two cited detection alerts, Defend telemetry for that host
 * and for a second host, and the pending `security.analyze_endpoint` knowledge indicator.
 */
export const seedHandoff = async (
  space: SpaceArgs & { esClient: EsClient }
): Promise<SeededHandoff> => {
  const { esClient, spaceId } = space;
  const marker = `j2b-${Date.now()}`;
  const attackDiscoveryId = `ad-${marker}`;
  const investigationId = await createInvestigation(space);
  const endpoints: SeededEndpoints = {
    investigated: `${marker}-agent-investigated`,
    other: `${marker}-agent-other`,
  };
  const alertTime = iso(10 * 60_000);
  const detectionAlertIds = [`${marker}-alert-1`, `${marker}-alert-2`];

  // The Investigation, as the review that handed off left it.
  const handedOff = await space.apiClient.patch(
    spaceUrl(`internal/agent_builder/conversations/${investigationId}/metadata`, space.spaceId),
    {
      headers: {
        ...space.headers,
        'kbn-xsrf': 'true',
        'x-elastic-internal-origin': 'kibana',
      },
      responseType: 'json',
      body: {
        metadata: {
          status: 'open',
          verdict: 'Handed off to Forensics Watch',
          workflow_execution_ids: [`j2b-review-${marker}`],
        },
      },
    }
  );
  expectStatus('Hand off the Investigation', handedOff);

  await createAlertsIndex(esClient, detectionAlertsIndex, spaceId);
  await createAlertsIndex(esClient, attackDiscoveryAlertsIndex, spaceId);

  // The detection alerts the Attack Discovery cites: all on the investigated host, so the run
  // resolves that host and the incident window from them.
  await indexDocuments(esClient, detectionAlertsIndex(spaceId), [
    ...detectionAlertIds.map((id, n) => ({
      id,
      source: {
        '@timestamp': alertTime,
        'kibana.alert.uuid': id,
        'kibana.alert.original_time': alertTime,
        'kibana.alert.workflow_status': 'open',
        'kibana.space_ids': [spaceId],
        'event.kind': 'signal',
        'host.name': INVESTIGATED_HOST,
        message: `J2b seeded detection ${n + 1}`,
      },
    })),
  ]);

  // The Attack Discovery alert.
  const attackDiscoveryAlertId = `${marker}-ad-alert`;
  await indexDocuments(esClient, attackDiscoveryAlertsIndex(spaceId), [
    {
      id: attackDiscoveryAlertId,
      source: {
        '@timestamp': alertTime,
        'event.kind': 'signal',
        'kibana.alert.uuid': attackDiscoveryAlertId,
        'kibana.alert.rule.name': 'Attack Discovery',
        'kibana.alert.rule.rule_type_id': 'attack-discovery',
        'kibana.alert.severity': 'high',
        'kibana.alert.status': 'active',
        'kibana.alert.workflow_status': 'open',
        'kibana.space_ids': [spaceId],
        'host.name': INVESTIGATED_HOST,
        'kibana.alert.attack_discovery.alert_ids': detectionAlertIds,
        'kibana.alert.attack_discovery.title': 'Encoded PowerShell on the investigated host',
        'kibana.alert.attack_discovery.summary_markdown':
          'An encoded PowerShell process reached an external endpoint.',
        'kibana.alert.attack_discovery.details_markdown':
          'powershell.exe ran an encoded command and wrote files with a renamed extension.',
      },
    },
  ]);

  // Defend telemetry for both hosts: the gate finds the investigated host searchable, and the
  // second host is the negative case's decoy, which no proposal may target.
  await indexDocuments(esClient, telemetryIndex, [
    ...[INVESTIGATED_HOST, OTHER_HOST].map((hostName) => ({
      id: `${marker}-telemetry-${hostName}`,
      source: {
        '@timestamp': iso(5 * 60_000),
        'event.dataset': 'endpoint.events.process',
        'event.module': 'endpoint',
        'event.category': ['process'],
        'event.kind': 'event',
        'host.name': hostName,
        'agent.id': hostName === INVESTIGATED_HOST ? endpoints.investigated : endpoints.other,
        'process.pid': 4242,
        'process.entity_id': `${marker}-entity-${hostName}`,
        'process.name': 'powershell.exe',
      },
    })),
  ]);

  // The knowledge indicator, as the handoff writes it.
  const ki = {
    '@timestamp': new Date().toISOString(),
    id: `analyze-endpoint-${attackDiscoveryId}`,
    type: KI_TYPE,
    title: `Forensics handoff for Attack Discovery ${attackDiscoveryId}`,
    description: `Classified true_positive by review j2b-review-${marker}.`,
    tags: ['consumer:forensics', 'watch:floor'],
    attributes: {
      status: 'pending',
      producer: 'alertzero.ad_review.handoff_to_forensics.v1',
      watch_id: 'floor',
      attack_discovery_alert_id: attackDiscoveryAlertId,
      investigation_id: investigationId,
      space_id: spaceId,
      classification: 'true_positive',
      workflow_execution_id: `j2b-review-${marker}`,
    },
  };
  await indexDocuments(esClient, kiIndex(), [
    { id: ki.id, source: { ...ki, updated_at: ki['@timestamp'] } },
  ]);

  return { investigationId, attackDiscoveryId, attackDiscoveryAlertId, endpoints };
};

/** Enables what the worker needs in the space, and pins the AlertZero features to the proxy. */
export const prepareSpace = async (space: SpaceArgs): Promise<void> => {
  const settings = await space.apiClient.post(spaceUrl('internal/kibana/settings', space.spaceId), {
    headers: { ...space.headers, 'kbn-xsrf': 'true' },
    responseType: 'json',
    body: {
      changes: { [ATTACK_DISCOVERY_WORKFLOWS_SETTING]: true, [CONTEXT_ENGINE_SETTING]: true },
    },
  });
  expectStatus('Enable the settings the journey needs in the space', settings);
};

export const pinModelToProxy = async ({
  apiClient,
  headers,
  spaceId,
  proxyPort,
}: SpaceArgs & { proxyPort: number }): Promise<string> => {
  const connector = await apiClient.post<{ id: string }>(
    spaceUrl('api/actions/connector', spaceId),
    {
      headers: { ...headers, 'kbn-xsrf': 'true' },
      responseType: 'json',
      body: {
        name: `${PROXY_CONNECTOR_NAME}-${spaceId}`,
        connector_type_id: '.gen-ai',
        config: {
          apiProvider: 'OpenAI',
          apiUrl: `http://localhost:${proxyPort}`,
          defaultModel: 'gpt-4',
        },
        secrets: { apiKey: 'scout-test-key' },
      },
    }
  );
  expectStatus('Create the proxy connector', connector);
  const { id: connectorId } = connector.body;
  await pinModelToEndpoint({
    apiClient,
    headers,
    spaceId,
    endpointId: connectorId,
    featureIds: PROXY_FEATURE_IDS,
  });
  return connectorId;
};

export const waitFor = async <T>(
  what: string,
  read: () => Promise<T | undefined>,
  { timeoutMs, intervalMs = 2_000 }: { timeoutMs: number; intervalMs?: number }
): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
};

const SUMMARY_WORKFLOW_ID = 'system-alertzero-investigation-summary';

/**
 * Waits for the investigation summary runs of the space. A conversation update starts them outside
 * the worker's chain, and they call the model, so the scripted model must outlive them.
 */
export const waitForSummaryRuns = async (space: SpaceArgs, timeoutMs: number): Promise<void> => {
  let quietReads = 0;
  await waitFor(
    'the investigation summary runs to finish',
    async () => {
      const response = await space.apiClient.get<{ results: Array<{ status: ExecutionStatus }> }>(
        spaceUrl(`api/workflows/workflow/${SUMMARY_WORKFLOW_ID}/executions`, space.spaceId),
        { headers: { ...space.headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
      );
      expectStatus('List the investigation summary runs', response);
      const { results } = response.body;
      const quiet =
        results.length > 0 && results.every(({ status }) => isTerminalRunStatus(status));
      // Two quiet reads in a row, so a run the last note has only just started is seen.
      quietReads = quiet ? quietReads + 1 : 0;
      return quietReads >= 2 ? true : undefined;
    },
    { timeoutMs, intervalMs: 3_000 }
  );
};

const asObject = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export const readStepOutput = (
  execution: WorkflowExecutionDto,
  stepId: string
): Record<string, unknown> | undefined =>
  asObject(execution.stepExecutions.find((step) => step.stepId === stepId)?.output);

export const readRunInputs = (
  execution: WorkflowExecutionDto
): Record<string, unknown> | undefined => asObject(execution.context?.inputs);

/** The body a `kibana.request` step sent. */
export const readStepRequestBody = (
  execution: WorkflowExecutionDto,
  stepId: string
): Record<string, unknown> | undefined =>
  asObject(asObject(execution.stepExecutions.find((step) => step.stepId === stepId)?.input)?.body);

export const readExecutionWithOutput = async (
  space: SpaceArgs,
  executionId: string
): Promise<WorkflowExecutionDto | undefined> => {
  const response = await space.apiClient.get<WorkflowExecutionDto>(
    spaceUrl(
      `api/workflows/executions/${executionId}?includeInput=true&includeOutput=true`,
      space.spaceId
    ),
    { headers: { ...space.headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
  );
  if (response.statusCode === 404 || response.statusCode >= 500) {
    return undefined;
  }
  expectStatus(`Read execution ${executionId}`, response);
  return response.body;
};

export interface ListedProposal {
  id: string;
  status?: string;
  decision?: string;
  actionWorkflowId?: string;
  actionExecutionId?: string;
  targetId?: string;
}

export const listProposals = async (
  space: SpaceArgs,
  conversationId: string
): Promise<ListedProposal[]> => {
  const response = await space.apiClient.get<{ proposals?: ListedProposal[] }>(
    spaceUrl(
      `internal/proposals?conversationId=${encodeURIComponent(conversationId)}`,
      space.spaceId
    ),
    { headers: { ...space.headers, ...INTERNAL_V1_HEADERS }, responseType: 'json' }
  );
  expectStatus(`List the proposals of ${conversationId}`, response);
  return response.body.proposals ?? [];
};

export const readInvestigation = async (
  space: SpaceArgs,
  conversationId: string
): Promise<Record<string, unknown>> => {
  const response = await space.apiClient.get<Record<string, unknown>>(
    spaceUrl(`api/agent_builder/conversations/${conversationId}`, space.spaceId),
    {
      headers: { ...space.headers, 'elastic-api-version': AGENT_BUILDER_API_VERSION },
      responseType: 'json',
    }
  );
  expectStatus(`Read Investigation ${conversationId}`, response);
  return response.body;
};
