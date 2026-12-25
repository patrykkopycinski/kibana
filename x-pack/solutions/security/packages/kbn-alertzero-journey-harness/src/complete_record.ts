/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { poll, type SpaceArgs } from './api';
import { isTerminalRunStatus, readExecution, type ChainNode, type ChainTrace } from './chain';
import { SUMMARY_WORKFLOW_ID } from './j2a';
import { writeRunRecord, type RunRecordInput } from './run_record';
import {
  checkCompleteness,
  listWorkflowRuns,
  readLaterTicks,
  readNestedGenerationRuns,
} from './space_runs';
import type { JourneyVerdict } from './verdict';

/** The event-triggered summary runs of the space, once all of them ended. */
const readEndedSummaryRuns = async (space: SpaceArgs, timeoutMs: number): Promise<ChainNode[]> => {
  const listed = await poll(
    `${SUMMARY_WORKFLOW_ID} to end`,
    async () => {
      const runs = await listWorkflowRuns(space, SUMMARY_WORKFLOW_ID);
      return runs.every(({ status }) => isTerminalRunStatus(status)) ? runs : undefined;
    },
    { timeoutMs }
  );
  return Promise.all(
    listed.map(async ({ id }) => {
      const { status, startedAt, usage } = await poll(
        `execution ${id} to be readable`,
        () => readExecution({ ...space, executionId: id }),
        { timeoutMs }
      );
      return { executionId: id, workflowId: SUMMARY_WORKFLOW_ID, status, startedAt, usage };
    })
  );
};

/**
 * Writes the run record of a journey that has its space to itself: the chain, the runs no child
 * route lists, and how the two compare with every run of the space.
 */
export const writeCompleteRunRecord = async (
  space: SpaceArgs,
  trace: ChainTrace,
  verdict: JourneyVerdict,
  input: RunRecordInput & { dir: string },
  { timeoutMs = 3 * 60_000 }: { timeoutMs?: number } = {}
) => {
  const unfinished: string[] = [];
  const ticks = await readLaterTicks(space, trace, {
    timeoutMs,
    onUnfinished: (message) => unfinished.push(message),
  });
  const chained = [...trace.nodes, ...ticks];
  const nested = await readNestedGenerationRuns(space, chained, {
    since: new Date(0).toISOString(),
    timeoutMs,
  });
  const summaries = await readEndedSummaryRuns(space, timeoutMs);
  const recorded = new Set(chained.map(({ executionId }) => executionId));
  const nodes = [
    ...chained,
    ...[...nested, ...summaries].filter(({ executionId }) => !recorded.has(executionId)),
  ];
  const checked = await checkCompleteness(space, nodes);
  const completeness =
    unfinished.length > 0 ? { ...checked, read_error: unfinished.join('; ') } : checked;
  const written = await writeRunRecord({ ...trace, nodes }, verdict, { ...input, completeness });
  return { ...written, completeness };
};
