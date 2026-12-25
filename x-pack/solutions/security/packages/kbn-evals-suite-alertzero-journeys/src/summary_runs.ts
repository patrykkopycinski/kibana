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
  readExecutionWithOutput,
  readStepOutput,
  readSteps,
  SUMMARY_WORKFLOW_ID,
  type ChainNode,
  type SpaceArgs,
} from '@kbn/alertzero-journey-harness';

/** A summary run and what its steps say about the model call. */
export interface SummaryRun extends ChainNode {
  /** Unset when the steps could not be read. */
  summarizeStarted?: boolean;
  stepsError?: string;
}

/** The step that calls the model; the one before it only waits. */
const SUMMARIZE_STEP_ID = 'summarize';

/**
 * The skip reasons `run_summary.ts` only returns before it calls the model. `cancelled` can also
 * follow the call and `incomplete` always does, so neither is listed.
 */
const SKIPPED_BEFORE_MODEL = new Set(['template', 'no_proposal', 'empty', 'no_connector']);

/** The reason the model step skipped without a model call; undefined when it cannot be told. */
const readSkipReason = async (space: SpaceArgs, executionId: string) => {
  try {
    const execution = await readExecutionWithOutput(space, executionId);
    const output = execution && readStepOutput(execution, SUMMARIZE_STEP_ID);
    const reason = String(output?.reason);
    return output?.skipped === true && SKIPPED_BEFORE_MODEL.has(reason) ? reason : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Reads from the run's steps whether it got to the model step. Only a run whose steps were read,
 * did not complete and have no such step is marked as having called no model.
 */
export const withSummarizeStep = async (
  space: SpaceArgs,
  run: ChainNode,
  timeoutMs = 30_000
): Promise<SummaryRun> => {
  const shortReadCounts = new Map<string, number>();
  try {
    const steps = await poll(
      `the steps of ${run.executionId} to be readable`,
      () => readSteps({ ...space, executionId: run.executionId, shortReadCounts }),
      { timeoutMs }
    );
    const summarizeStarted = steps.some(
      ({ stepId, status }) => stepId === SUMMARIZE_STEP_ID && status !== 'skipped'
    );
    if (summarizeStarted) {
      const reason =
        run.status === 'completed' ? await readSkipReason(space, run.executionId) : undefined;
      if (!reason) return { ...run, summarizeStarted };
      return {
        ...run,
        summarizeStarted: false,
        noModelCall: `its summarize step skipped before the model call: ${reason}`,
      };
    }
    if (run.status === 'completed') {
      return { ...run, stepsError: 'completed without a summarize step' };
    }
    return { ...run, summarizeStarted, noModelCall: 'its summarize step never started' };
  } catch (error) {
    return { ...run, stepsError: String(error) };
  }
};

/**
 * The `investigation_summary` runs since `since`: event-triggered, so outside the chain. Waits
 * until all ended and one was not cancelled, since each journal note cancels the one in progress.
 */
export const readSummaryRuns = async (
  space: SpaceArgs,
  since: string,
  timeoutMs: number
): Promise<SummaryRun[]> => {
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
      return withSummarizeStep(space, {
        executionId,
        workflowId: SUMMARY_WORKFLOW_ID,
        status: run.status,
        startedAt: run.startedAt,
        usage: run.usage,
      });
    })
  );
};
