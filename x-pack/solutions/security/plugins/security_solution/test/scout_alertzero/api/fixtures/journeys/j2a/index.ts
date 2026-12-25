/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { expect } from '@kbn/scout-security/api';
import type { EsClient } from '@kbn/scout-security';
import type { WorkflowExecutionDto } from '@kbn/workflows';
import {
  expectStatus,
  INTERNAL_V1_HEADERS,
  pinModelToEndpoint,
  PUBLIC_API_HEADERS,
  runsOf,
  type ChainNode,
  type ChainTrace,
  type SpaceArgs,
} from '@kbn/alertzero-journey-harness';
import { ALERTZERO_BALANCED_INFERENCE_FEATURE_ID } from '@kbn/alertzero-common';
import { spaceUrl } from '../../helpers';
import { PROXY_CONNECTOR_NAME } from './constants';

/** The per-space worker the journey starts. */
export const WORKER_ID = 'system-security-floor-attack-discovery';
/** The workflow the floor worker runs: the chain root's first child. */
export const RUNNER_WORKFLOW_ID = 'system-security-attack-discovery-worker';
export const GENERATION_WORKFLOW_ID = 'system-security-attack-discovery-batched-generation';
export const ATTACH_WORKFLOW_ID = 'system-security-attack-discovery-attach';
export const REVIEW_WORKFLOW_ID = 'system-security-attack-discovery-review';
export const ANALYSIS_WORKFLOW_ID = 'system-security-attack-discovery-fp-tp-analysis';
export const JOURNAL_NOTE_WORKFLOW_ID = 'system-alertzero-journal-note';
export const PROPOSAL_GATE_WORKFLOW_ID = 'system-create-alertzero-proposal';
export const HANDOFF_ACTION_WORKFLOW_ID = 'system-alertzero-action-handoff-to-forensics';
export const SUMMARY_WORKFLOW_ID = 'system-alertzero-investigation-summary';

/** The AI index the handoff writes its knowledge indicator into. */
export const FORENSICS_AI_INDEX_ID = 'security-investigations';
/** The tag the review puts on the alerts of a closed false-positive chain. */
export const FP_CHAIN_TAG = 'az:ad_fp_chain';

/**
 * The features the journey pins to the proxy: the review's agent step and the generation's
 * template completions each resolve their own.
 */
export const PROXY_FEATURE_IDS: readonly string[] = [
  ALERTZERO_BALANCED_INFERENCE_FEATURE_ID,
  'alertzero_frontier',
  'alertzero_template_models',
];

/** One alert of a seeded incident: its time and any alert fields. */
export interface SeededAlert {
  '@timestamp': string;
  [field: string]: unknown;
}

/**
 * Three open alerts of one incident, recent enough to be inside generation's lookback.
 * Generation receives them anonymized, as `A1`, `A2`, `A3` (see `generationReply`).
 */
export const seededAlerts = (now = new Date()): SeededAlert[] => {
  const at = new Date(now.getTime() - 5 * 60_000).toISOString();
  return [1, 2, 3].map((n) => ({
    '@timestamp': at,
    'kibana.alert.workflow_status': 'open',
    'kibana.alert.rule.name': `J2a seeded rule ${n}`,
    message: `J2a seeded alert ${n}`,
  }));
};

/** The per-space setting that turns Attack Discovery workflows on for one space. */
const ATTACK_DISCOVERY_WORKFLOWS_SETTING = 'securitySolution:enableAttackDiscoveryWorkflows';
/** The handoff action writes a knowledge indicator, which needs the Context Engine. */
const CONTEXT_ENGINE_SETTING = 'contextEngine:enabled';
/** Where the AI Assistant keeps a space's anonymization fields. */
const anonymizationFieldsIndex = (spaceId: string): string =>
  `.kibana-elastic-ai-assistant-anonymization-fields-${spaceId}`;

/**
 * Prepares a fresh space for generation: Attack Discovery workflows on, then the AI Assistant
 * resources that a first read of the anonymization fields installs. The kbn-evals worker suite
 * readies its space the same way (`prepareWorkerSpace` in kbn-evals-suite-attack-discovery-worker).
 */
export const prepareGeneration = async (
  space: SpaceArgs & { esClient: EsClient }
): Promise<void> => {
  const settings = await space.apiClient.post(spaceUrl('internal/kibana/settings', space.spaceId), {
    headers: { ...space.headers, 'kbn-xsrf': 'true' },
    responseType: 'json',
    body: {
      changes: { [ATTACK_DISCOVERY_WORKFLOWS_SETTING]: true, [CONTEXT_ENGINE_SETTING]: true },
    },
  });
  expectStatus('Enable Attack Discovery workflows in the space', settings);
  const fields = await space.apiClient.get(
    spaceUrl('api/security_ai_assistant/anonymization_fields/_find?per_page=1', space.spaceId),
    { headers: { ...space.headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
  );
  expectStatus('Read the anonymization fields', fields);
  await waitFor(
    'the anonymization fields index',
    async () =>
      (await space.esClient.indices.exists({ index: anonymizationFieldsIndex(space.spaceId) }))
        ? space.spaceId
        : undefined,
    { timeoutMs: 30_000, intervalMs: 1_000 }
  );
};

/** Creates a space-scoped `.gen-ai` connector on the LLM proxy and pins the journey's features to it. */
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

/** An alert of the incident, as the alerts index holds it. */
export interface IndexedAlert {
  id: string;
  status?: string;
  tags: string[];
}

/** Reads the incident's alerts back: id, workflow status and tags. */
export const readIncidentAlerts = async ({
  esClient,
  spaceId,
  tag,
}: {
  esClient: EsClient;
  spaceId: string;
  /** The incident tag every seeded alert carries. */
  tag: string;
}): Promise<IndexedAlert[]> => {
  const response = await esClient.search<{
    'kibana.alert.workflow_status'?: string;
    'kibana.alert.workflow_tags'?: string[];
  }>({
    index: `.alerts-security.alerts-${spaceId}`,
    size: 100,
    _source: ['kibana.alert.workflow_status', 'kibana.alert.workflow_tags'],
    query: { term: { 'kibana.alert.workflow_tags': tag } },
  });
  return response.hits.hits.map(({ _id: id, _source: source }) => ({
    id: id ?? '',
    status: source?.['kibana.alert.workflow_status'],
    tags: source?.['kibana.alert.workflow_tags'] ?? [],
  }));
};

/** The workflow status of every Attack Discovery the space's generation persisted. */
export const readAttackStatuses = async ({
  esClient,
  spaceId,
}: {
  esClient: EsClient;
  spaceId: string;
}): Promise<Array<string | undefined>> => {
  const response = await esClient.search<{ 'kibana.alert.workflow_status'?: string }>({
    index: `.adhoc.alerts-security.attack.discovery.alerts-${spaceId}`,
    size: 100,
    _source: ['kibana.alert.workflow_status'],
  });
  return response.hits.hits.map(({ _source: source }) => source?.['kibana.alert.workflow_status']);
};

/** The fields of a knowledge indicator the journey asserts. */
export interface Indicator {
  type?: string;
  tags?: string[];
  attributes?: Record<string, unknown>;
}

/**
 * The space's pending handoff indicators, with the index and filters of the
 * `search_pending_indicators` step of the Forensics sweep (`forensics_endpoint_analysis.yaml`).
 */
export const readPendingIndicators = async ({
  esClient,
  spaceId,
}: {
  esClient: EsClient;
  spaceId: string;
}): Promise<Array<{ id: string; indicator: Indicator }>> => {
  const response = await esClient.search<Indicator & { id?: string }>({
    index: `ai-index-idx-${FORENSICS_AI_INDEX_ID}`,
    ignore_unavailable: true,
    allow_no_indices: true,
    size: 100,
    query: {
      bool: {
        filter: [
          { term: { type: 'security.analyze_endpoint' } },
          { term: { 'attributes.status': 'pending' } },
          { term: { 'attributes.space_id': spaceId } },
          { range: { '@timestamp': { gte: 'now-7d' } } },
        ],
      },
    },
  });
  return response.hits.hits.map(({ _id, _source: source }) => ({
    id: source?.id ?? _id ?? '',
    indicator: source ?? {},
  }));
};

/** Polls `read` until it returns a value, or fails naming what it waited for. */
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

/** One run of a workflow in the trace: fails when the chain has none or several. */
export const singleRun = (trace: ChainTrace, workflowId: string): ChainNode => {
  const runs = runsOf(trace, workflowId);
  expect(runs, `one run of ${workflowId}`).toHaveLength(1);
  return runs[0];
};

const asObject = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** The output of one step of an execution read with `includeOutput=true`. */
export const readStepOutput = (
  execution: WorkflowExecutionDto,
  stepId: string
): Record<string, unknown> | undefined =>
  asObject(execution.stepExecutions.find((step) => step.stepId === stepId)?.output);

/** The `inputs` a run was started with. */
export const readRunInputs = (
  execution: WorkflowExecutionDto
): Record<string, unknown> | undefined => asObject(execution.context?.inputs);

/** The execution with its step outputs; the harness's `readExecution` leaves them out. */
export const readExecutionWithOutput = async (
  space: SpaceArgs,
  executionId: string
): Promise<WorkflowExecutionDto | undefined> => {
  const response = await space.apiClient.get<WorkflowExecutionDto>(
    spaceUrl(`api/workflows/executions/${executionId}?includeOutput=true`, space.spaceId),
    { headers: { ...space.headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
  );
  if (response.statusCode === 404 || response.statusCode >= 500) {
    return undefined;
  }
  expectStatus(`Read execution ${executionId}`, response);
  return response.body;
};

/**
 * Why each failed run of the chain failed: its failed step and the error the execution recorded.
 * Best effort, for failure messages.
 */
export const describeFailedRuns = async (space: SpaceArgs, trace: ChainTrace): Promise<string> => {
  const failed = trace.nodes.filter(({ status }) => status === 'failed');
  const described = await Promise.all(
    failed.map(async ({ workflowId, executionId }) => {
      const execution = await readExecutionWithOutput(space, executionId);
      const step = execution?.stepExecutions.find(({ status }) => status === 'failed');
      // A run failed by a failed child records the cause at the execution level; a failed
      // generation batch leaves its causes in the verdict step's output.
      const batchErrors = asObject(step?.output)?.batch_errors;
      const reason =
        step?.error?.message ??
        execution?.error?.message ??
        (Array.isArray(batchErrors) && batchErrors.length > 0
          ? JSON.stringify(batchErrors)
          : 'no step error recorded');
      return `${workflowId} ${executionId} failed at step ${step?.stepId ?? '?'}: ${JSON.stringify(reason).slice(0, 1500)}`;
    })
  );
  // A failed generation batch fails the worker through its child, while the batched
  // generation run itself ends `completed` with the per-batch causes in its output.
  const generation = trace.nodes.find(({ workflowId }) => workflowId === GENERATION_WORKFLOW_ID);
  const generationRun =
    generation && (await readExecutionWithOutput(space, generation.executionId));
  const batchErrors = generationRun?.stepExecutions.flatMap(({ output }) => {
    const errors = asObject(output)?.batch_errors;
    return Array.isArray(errors) ? [errors] : [];
  });
  const batches =
    batchErrors && batchErrors.length > 0
      ? `\n${GENERATION_WORKFLOW_ID} ${generation?.executionId} batch_errors: ${JSON.stringify(batchErrors).slice(0, 2000)}`
      : '';
  return [...described, batches.trim()].filter((line) => line !== '').join('\n');
};

/** Waits for the review to write its Investigation id, and returns it. */
export const waitForInvestigationId = async (
  space: SpaceArgs,
  reviewExecutionId: string,
  timeoutMs: number
): Promise<string> =>
  waitFor(
    `review ${reviewExecutionId} to open its Investigation`,
    async () => {
      const review = await readExecutionWithOutput(space, reviewExecutionId);
      const id = review && readStepOutput(review, 'resolve_investigation_id')?.investigation_id;
      return typeof id === 'string' ? id : undefined;
    },
    { timeoutMs }
  );

/** A proposal of an Investigation, as the internal proposals route lists it. */
export interface ListedProposal {
  id: string;
  status?: string;
}

/** The proposals of an Investigation, through the internal proposals route. */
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

/** The metadata of an Investigation, as its conversation route reports it. */
export const readInvestigation = async (
  space: SpaceArgs,
  conversationId: string
): Promise<Record<string, unknown>> => {
  const response = await space.apiClient.get<Record<string, unknown>>(
    spaceUrl(`api/agent_builder/conversations/${conversationId}`, space.spaceId),
    { headers: { ...space.headers, 'elastic-api-version': '2023-10-31' }, responseType: 'json' }
  );
  expectStatus(`Read Investigation ${conversationId}`, response);
  return response.body;
};
