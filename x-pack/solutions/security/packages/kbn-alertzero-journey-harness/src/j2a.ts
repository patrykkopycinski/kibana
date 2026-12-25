/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { WorkflowExecutionDto } from '@kbn/workflows';
import type { EsClient } from '@kbn/scout-security';
import { ALERTZERO_BALANCED_INFERENCE_FEATURE_ID } from '@kbn/alertzero-common';
import { expectStatus, poll, PUBLIC_API_HEADERS, type SpaceArgs } from './api';
import { spaceUrl } from './url';

/** The per-space worker the J2a journey starts. */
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

/**
 * The features the J2a journey pins to its model: the review's agent step and the generation's
 * template completions each resolve their own.
 */
export const J2A_FEATURE_IDS: readonly string[] = [
  ALERTZERO_BALANCED_INFERENCE_FEATURE_ID,
  'alertzero_frontier',
  'alertzero_template_models',
];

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
  await poll(
    'the anonymization fields index',
    async () =>
      (await space.esClient.indices.exists({ index: anonymizationFieldsIndex(space.spaceId) }))
        ? space.spaceId
        : undefined,
    { timeoutMs: 30_000 }
  );
};

/** The value as a plain object, or undefined. */
export const asObject = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * The output of one step of an execution read with `includeOutput=true`: of its last record that
 * has one, as a step with a timeout also has a timeout-zone record without output.
 */
export const readStepOutput = (
  execution: WorkflowExecutionDto,
  stepId: string
): Record<string, unknown> | undefined =>
  asObject(
    [...execution.stepExecutions]
      .reverse()
      .find((step) => step.stepId === stepId && step.output != null)?.output
  );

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
