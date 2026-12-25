/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { EsClient } from '@kbn/scout-security';
import { createDetectionsApi } from '@kbn/security-solution-test-api-clients/scout';
import { PROPOSALS_INTERNAL_URL, type ListProposalsResponse } from '@kbn/proposals-common';
import type { WorkflowExecutionDto, WorkflowExecutionListDto } from '@kbn/workflows';
import {
  expectStatus,
  INTERNAL_V1_HEADERS,
  isTerminalRunStatus,
  poll,
  PUBLIC_API_HEADERS,
  type SpaceArgs,
} from '@kbn/alertzero-journey-harness';
import { spaceUrl } from '../../helpers';
import { GAP_INDICATOR_INDEX } from '../../rule_coverage/common';

export const markGapProcessed = async (esClient: EsClient, indicatorId: string) => {
  await esClient.update({
    index: GAP_INDICATOR_INDEX,
    id: indicatorId,
    refresh: 'wait_for',
    script: `ctx._source.attributes.status = 'processed'`,
  });
};

export { coverageCleanUpSteps } from '../../rule_coverage/cleanup';
export {
  AGENT_ANSWER_FIELD,
  draftAnswer,
  draftedRule,
  NO_COVERAGE_VERDICT,
} from '../../rule_coverage/answers';
export { listSpaceRules, readGapStatus } from '../../rule_coverage/results';
export { enableContextEngineInSpace, seedCoverageGap } from '../../rule_coverage/seed';

const SUMMARY_WORKFLOW_ID = 'system-alertzero-investigation-summary';
const SUMMARY_WAIT_TIMEOUT_MS = 180_000;
/** Where Kibana keeps the `security-rule` assets of the prebuilt rules package. */
const RULE_ASSET_INDEX = '.kibana_security_solution';

export const PREBUILT_RULE_VERSION = 1;

const ruleAssetId = (ruleId: string): string => `security-rule:${ruleId}_${PREBUILT_RULE_VERSION}`;

const queryRule = (ruleId: string) => ({
  rule_id: ruleId,
  name: `${ruleId} rule`,
  description: 'Scout J5 journey rule.',
  type: 'query' as const,
  language: 'kuery' as const,
  query: 'process.name: "ncat"',
  severity: 'medium' as const,
  risk_score: 47,
});

/** A rule of the space that covers the gap but is turned off. */
export const createDisabledRule = async ({
  apiClient,
  headers,
  spaceId,
  ruleId,
}: SpaceArgs & { ruleId: string }): Promise<void> => {
  const response = await createDetectionsApi(apiClient).createRule(
    { body: { ...queryRule(ruleId), enabled: false } },
    { headers, kibanaSpace: spaceId }
  );
  expectStatus('Create the disabled rule', response);
};

/** A prebuilt rule that is available to install, without the package from the registry. */
export const createPrebuiltRuleAsset = async (esClient: EsClient, ruleId: string) => {
  await esClient.index({
    index: RULE_ASSET_INDEX,
    id: ruleAssetId(ruleId),
    refresh: 'wait_for',
    document: {
      type: 'security-rule',
      references: [],
      coreMigrationVersion: '8.6.0',
      updated_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      'security-rule': { ...queryRule(ruleId), version: PREBUILT_RULE_VERSION },
    },
  });
};

export const deletePrebuiltRuleAsset = async (esClient: EsClient, ruleId: string) => {
  await esClient.delete(
    { index: RULE_ASSET_INDEX, id: ruleAssetId(ruleId), refresh: 'wait_for' },
    { ignore: [404] }
  );
};

/**
 * Every proposal of the space, or undefined while the proposals index has no active shard yet: the
 * route answers 500 until then. For polls only.
 */
export const readSpaceProposals = async ({ apiClient, headers, spaceId }: SpaceArgs) => {
  const response = await apiClient.get<ListProposalsResponse>(
    spaceUrl(PROPOSALS_INTERNAL_URL, spaceId),
    { headers: { ...headers, ...INTERNAL_V1_HEADERS }, responseType: 'json' }
  );
  if (
    response.statusCode === 500 &&
    JSON.stringify(response.body).includes('no_shard_available_action_exception')
  ) {
    return undefined;
  }
  expectStatus('List the proposals of the space', response);
  return response.body.proposals;
};

/** Every proposal of the space. */
export const listSpaceProposals = async (space: SpaceArgs) => {
  const proposals = await readSpaceProposals(space);
  if (!proposals) {
    throw new Error('List the proposals of the space: no active shard');
  }
  return proposals;
};

export const readExecution = async ({
  apiClient,
  headers,
  spaceId,
  executionId,
}: SpaceArgs & { executionId: string }): Promise<WorkflowExecutionDto> => {
  const response = await apiClient.get<WorkflowExecutionDto>(
    spaceUrl(`api/workflows/executions/${executionId}?includeOutput=true`, spaceId),
    { headers: { ...headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
  );
  expectStatus(`Read the execution ${executionId}`, response);
  return response.body;
};

/**
 * Waits for the investigation summary runs of a space with an investigation. They start outside
 * the worker's chain and call the model, so the scripted model must outlive them.
 */
export const waitForSummaryRuns = async ({
  apiClient,
  headers,
  spaceId,
  onPoll,
}: SpaceArgs & { onPoll: () => void }): Promise<void> => {
  let quietReads = 0;
  const runs = await poll(
    `the runs of ${SUMMARY_WORKFLOW_ID} to end`,
    async () => {
      const response = await apiClient.get<WorkflowExecutionListDto>(
        spaceUrl(`api/workflows/workflow/${SUMMARY_WORKFLOW_ID}/executions`, spaceId),
        { headers: { ...headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
      );
      expectStatus(`List the runs of ${SUMMARY_WORKFLOW_ID}`, response);
      const { results } = response.body;
      const quiet =
        results.length > 0 && results.every(({ status }) => isTerminalRunStatus(status));
      // Two quiet reads in a row, so a run the last note or decision only just started is seen.
      quietReads = quiet ? quietReads + 1 : 0;
      return quietReads >= 2 ? results : undefined;
    },
    { timeoutMs: SUMMARY_WAIT_TIMEOUT_MS, intervalMs: 3_000, onPoll }
  );
  // A newer conversation update can cancel or skip a run; a failed one must not pass unnoticed.
  const broken = runs.filter(({ status }) => status === 'failed' || status === 'timed_out');
  if (broken.length > 0) {
    const statuses = broken.map(({ id, status }) => `${id}: ${status}`).join(', ');
    throw new Error(`Failed runs of ${SUMMARY_WORKFLOW_ID}: ${statuses}`);
  }
};
