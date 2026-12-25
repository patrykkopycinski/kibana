/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { expectStatus, poll, PollTimeoutError, PUBLIC_API_HEADERS, type SpaceArgs } from './api';
import {
  isChainSettled,
  isTerminalRunStatus,
  readChain,
  readExecution,
  type ChainNode,
  type ChainTrace,
} from './chain';
import { GENERATION_WORKFLOW_ID } from './j2a';

/** What the batched generation's route schedules per batch: no child route lists these runs. */
export const NESTED_RETRIEVAL_WORKFLOW_ID = 'system-attack-discovery-alert-retrieval';
export const NESTED_GENERATION_WORKFLOW_ID = 'system-attack-discovery-generation';
export const NESTED_VALIDATE_WORKFLOW_ID = 'system-attack-discovery-validate';

/** Why the nested retrieval and validation runs cost 0: their definitions have no model step. */
const NESTED_NO_MODEL_CALL: Readonly<Record<string, string>> = {
  [NESTED_RETRIEVAL_WORKFLOW_ID]: 'its one step, defaultAlertRetrieval, only queries alerts',
  [NESTED_VALIDATE_WORKFLOW_ID]:
    'its steps, defaultValidation and persistDiscoveries, only check and write discoveries',
};

const PAGE_SIZE = 100;

interface ListedRun {
  id: string;
  workflowId?: string;
  status: ChainNode['status'];
  startedAt?: string;
}

/** Every run the listing route at `path` returns, page by page. */
const listRuns = async (space: SpaceArgs, path: string): Promise<ListedRun[]> => {
  const runs: ListedRun[] = [];
  for (let page = 1; ; page++) {
    const response = await space.apiClient.get<{ results: ListedRun[]; total: number }>(
      `s/${space.spaceId}/${path}?size=${PAGE_SIZE}&page=${page}`,
      { headers: { ...space.headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
    );
    expectStatus(`List the runs at ${path}`, response);
    const { results, total } = response.body;
    runs.push(...results);
    if (runs.length >= total) {
      return runs;
    }
    if (results.length === 0) {
      throw new Error(`The runs at ${path} stopped at ${runs.length} of ${total}`);
    }
  }
};

export const listWorkflowRuns = (space: SpaceArgs, workflowId: string): Promise<ListedRun[]> =>
  listRuns(space, `api/workflows/workflow/${workflowId}/executions`);

/** Every workflow run of the space, whatever started it. */
export const readSpaceRuns = (space: SpaceArgs): Promise<ListedRun[]> =>
  listRuns(space, 'api/workflows/workflow/executions');

/** The batched generation run that was running last before `startedAt`. */
const parentOf = (parents: readonly ChainNode[], startedAt: string): ChainNode | undefined =>
  parents
    .filter((parent) => Date.parse(parent.startedAt ?? '') <= Date.parse(startedAt))
    .sort((a, b) => Date.parse(b.startedAt ?? '') - Date.parse(a.startedAt ?? ''))[0];

/**
 * The retrieval, generation and validation runs behind the trace's batched generation, listed per
 * workflow id. The generation's model calls are counted on the batched generation run, from its
 * token usage rows.
 */
export const readNestedGenerationRuns = async (
  space: SpaceArgs,
  nodes: readonly ChainNode[],
  { since, timeoutMs }: { since: string; timeoutMs: number }
): Promise<ChainNode[]> => {
  const parents = nodes.filter(({ workflowId }) => workflowId === GENERATION_WORKFLOW_ID);
  if (parents.length === 0) {
    return [];
  }
  const workflowIds = [
    NESTED_RETRIEVAL_WORKFLOW_ID,
    NESTED_GENERATION_WORKFLOW_ID,
    NESTED_VALIDATE_WORKFLOW_ID,
  ];
  const listed = await poll(
    'the nested generation runs to end',
    async () => {
      const byWorkflow = await Promise.all(
        workflowIds.map(async (workflowId) => {
          const runs = await listWorkflowRuns(space, workflowId);
          return runs
            .filter(({ startedAt }) => Date.parse(startedAt ?? '') >= Date.parse(since))
            .map((run) => ({ ...run, workflowId }));
        })
      );
      const runs = byWorkflow.flat();
      return runs.every(({ status }) => isTerminalRunStatus(status)) ? runs : undefined;
    },
    { timeoutMs }
  );
  return listed.map(({ id, workflowId, status, startedAt }) => {
    const parent = parentOf(parents, String(startedAt))?.executionId;
    const noModelCall = NESTED_NO_MODEL_CALL[workflowId];
    return {
      executionId: id,
      workflowId,
      status,
      startedAt,
      ...(parent ? { parentExecutionId: parent } : {}),
      ...(noModelCall ? { noModelCall } : parent ? { countedOn: parent } : {}),
    };
  });
};

/**
 * The runs of the root's workflow that the trace does not hold, each with what it started: a
 * scheduled worker ticks again while the journey runs, and every tick is a root of its own.
 * `timeoutMs` covers all ticks together. A tick that has not ended by then is left out, so the
 * completeness check names it as missing, and `onUnfinished` says so.
 */
export const readLaterTicks = async (
  space: SpaceArgs,
  { rootExecutionId, nodes }: ChainTrace,
  { timeoutMs, onUnfinished }: { timeoutMs: number; onUnfinished: (message: string) => void }
): Promise<ChainNode[]> => {
  if (!nodes.some(({ executionId }) => executionId === rootExecutionId)) {
    return [];
  }
  const deadline = Date.now() + timeoutMs;
  const remaining = () => {
    const left = Math.max(deadline - Date.now(), 0);
    return { timeoutMs: left, intervalMs: Math.max(Math.min(left, 2_000), 1) };
  };
  // Read from the execution: a journey renames the root node to the generic worker id, but the
  // runs are listed under the id installed for the space.
  const { workflowId } = await poll(
    `execution ${rootExecutionId} to be readable`,
    () => readExecution({ ...space, executionId: rootExecutionId }),
    remaining()
  );
  const recorded = new Set(nodes.map(({ executionId }) => executionId));
  const ticks: ChainNode[] = [];
  for (const { id } of await listWorkflowRuns(space, String(workflowId))) {
    if (!recorded.has(id)) {
      try {
        const trace = await poll(
          `the tick ${id} to end`,
          async () => {
            const read = await readChain({ ...space, rootExecutionId: id });
            return read && isChainSettled(read) ? read : undefined;
          },
          remaining()
        );
        ticks.push(...trace.nodes.filter(({ executionId }) => !recorded.has(executionId)));
      } catch (error) {
        if (!(error instanceof PollTimeoutError)) {
          throw error;
        }
        onUnfinished(`the tick ${id} had not ended within the ${timeoutMs}ms for all later ticks`);
      }
    }
  }
  return ticks;
};

/** How a record's segments compare with every run of its space. */
export interface Completeness {
  space_runs: number;
  /** Runs of the space the record has no segment for. */
  missing: Array<{ workflow_id: string; workflow_execution_id: string; status: string }>;
  /** Segments the space listing does not show: the listing cannot prove completeness. */
  not_listed: string[];
  read_error?: string;
}

export const compareRuns = (
  spaceRuns: readonly ListedRun[],
  nodes: ReadonlyArray<Pick<ChainNode, 'executionId'>>
): Completeness => {
  const recorded = new Set(nodes.map(({ executionId }) => executionId));
  const listed = new Set(spaceRuns.map(({ id }) => id));
  return {
    space_runs: spaceRuns.length,
    missing: spaceRuns
      .filter(({ id }) => !recorded.has(id))
      .map(({ id, workflowId, status }) => ({
        workflow_id: workflowId ?? 'unknown',
        workflow_execution_id: id,
        status,
      })),
    not_listed: [...recorded].filter((id) => !listed.has(id)),
  };
};

/** True when the record holds exactly the runs of its space. */
export const isComplete = ({ missing, not_listed: notListed, read_error: error }: Completeness) =>
  error === undefined && missing.length === 0 && notListed.length === 0;

/** Reads the space's runs and compares them; a failed read is reported, never thrown. */
export const checkCompleteness = async (
  space: SpaceArgs,
  nodes: ReadonlyArray<Pick<ChainNode, 'executionId'>>
): Promise<Completeness> => {
  try {
    return compareRuns(await readSpaceRuns(space), nodes);
  } catch (error) {
    return { space_runs: 0, missing: [], not_listed: [], read_error: String(error) };
  }
};
