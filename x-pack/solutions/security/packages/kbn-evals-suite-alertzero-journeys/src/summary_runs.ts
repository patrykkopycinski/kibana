/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  isTerminalRunStatus,
  poll,
  PUBLIC_API_HEADERS,
  readExecution,
  SUMMARY_WORKFLOW_ID,
  type ChainNode,
  type SpaceArgs,
} from '@kbn/alertzero-journey-harness';

/**
 * The `investigation_summary` runs since `since`: event-triggered, so outside the chain. Waits
 * until all ended and one was not cancelled, since each journal note cancels the one in progress.
 */
export const readSummaryRuns = async (
  space: SpaceArgs,
  since: string,
  timeoutMs: number
): Promise<ChainNode[]> => {
  const ids = await poll(
    `${SUMMARY_WORKFLOW_ID} to end`,
    async () => {
      const response = await space.apiClient.get<{
        results?: Array<{ id: string; startedAt?: string; status: ChainNode['status'] }>;
      }>(`s/${space.spaceId}/api/workflows/workflow/${SUMMARY_WORKFLOW_ID}/executions`, {
        headers: { ...space.headers, ...PUBLIC_API_HEADERS },
        responseType: 'json',
      });
      if (response.statusCode !== 200) return undefined;
      const runs = (response.body.results ?? []).filter(
        ({ startedAt }) => startedAt !== undefined && Date.parse(startedAt) >= Date.parse(since)
      );
      const ended = runs.every(({ status }) => isTerminalRunStatus(status));
      return ended && runs.some(({ status }) => status !== 'cancelled')
        ? runs.map(({ id }) => id)
        : undefined;
    },
    { timeoutMs }
  );
  return Promise.all(
    ids.map(async (executionId) => {
      const run = await poll(
        `execution ${executionId} to be readable`,
        () => readExecution({ ...space, executionId }),
        { timeoutMs: 30_000 }
      );
      return {
        executionId,
        workflowId: SUMMARY_WORKFLOW_ID,
        status: run.status,
        startedAt: run.startedAt,
        usage: run.usage,
      };
    })
  );
};
