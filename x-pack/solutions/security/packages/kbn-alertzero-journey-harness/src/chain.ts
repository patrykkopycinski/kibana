/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  isTerminalStatus,
  WORKFLOW_EXECUTE_ASYNC_STEP_TYPE,
  type ChildWorkflowExecutionItem,
  type EsWorkflowStepExecution,
  type WorkflowExecutionDto,
  type WorkflowStepExecutionListDto,
} from '@kbn/workflows';
import {
  expectStatus,
  isTransientStatus,
  poll,
  PUBLIC_API_HEADERS,
  spaceUrl,
  type SpaceArgs,
} from './api';

/** How the run that started a child invoked it. */
export type ChildInvocation = 'sync' | 'async';

/** One run of the chain, with the run that started it. */
export interface ChainNode {
  executionId: string;
  workflowId: string;
  status: WorkflowExecutionDto['status'];
  parentExecutionId?: string;
  /** Set on every run but the root: through `workflow.execute` (waits for the child) or `workflow.executeAsync`. */
  invocation?: ChildInvocation;
  startedAt?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    /** Only token usage log rows carry it: the engine's execution usage has no cache writes. */
    cacheWriteTokens?: number;
    totalTokens: number;
  };
  /** Why the run is known to have called no model, so it costs 0 without usage. */
  noModelCall?: string;
  /** The run whose segment holds the tokens of this run's model calls, so this one costs 0. */
  countedOn?: string;
}

/** The root run and every run it started through `workflow.execute` or `workflow.executeAsync`, at any depth. */
export interface ChainTrace {
  rootExecutionId: string;
  nodes: ChainNode[];
}

export const readExecution = async ({
  apiClient,
  headers,
  spaceId,
  executionId,
}: SpaceArgs & { executionId: string }): Promise<WorkflowExecutionDto | undefined> => {
  const response = await apiClient.get<WorkflowExecutionDto>(
    spaceUrl(`api/workflows/executions/${executionId}?includeOutput=false`, spaceId),
    { headers: { ...headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
  );
  if (isTransientStatus(response.statusCode)) {
    return undefined;
  }
  expectStatus(`Read execution ${executionId}`, response);
  return response.body;
};

/** Reads the execution route: its status and body, for a caller that treats 404 on its own. */
const readExecutionStatus = async (
  args: SpaceArgs & { executionId: string }
): Promise<{ statusCode: number; body: WorkflowExecutionDto }> =>
  args.apiClient.get<WorkflowExecutionDto>(
    spaceUrl(`api/workflows/executions/${args.executionId}?includeOutput=false`, args.spaceId),
    { headers: { ...args.headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
  );

/** How many consecutive polls a child may answer 404 before the teardown stops waiting for it. */
export const CHILD_NOT_FOUND_POLLS = 3;

/**
 * The execution route answered 404 for a child on `CHILD_NOT_FOUND_POLLS` consecutive walks: it
 * was purged, and no wait brings it back.
 */
export class ChildNotFoundError extends Error {
  readonly executionId: string;

  constructor(executionId: string) {
    super(`Execution ${executionId} answered 404 on ${CHILD_NOT_FOUND_POLLS} consecutive reads`);
    this.name = 'ChildNotFoundError';
    this.executionId = executionId;
  }
}

/**
 * True when the route answers 404 for the execution: it is gone, or its space is. Used by the
 * teardown, which has nothing to wait for then.
 */
export const isExecutionMissing = async (
  args: SpaceArgs & { executionId: string }
): Promise<boolean> => {
  const response = await readExecutionStatus(args);
  if (isTransientStatus(response.statusCode) && response.statusCode !== 404) {
    return false;
  }
  expectStatus(`Read execution ${args.executionId}`, response, [200, 404]);
  return response.statusCode === 404;
};

// TODO(#297368): replace this walk with the chain seam of WorkflowRunFixture once it merges.
const readChildren = async ({
  apiClient,
  headers,
  spaceId,
  executionId,
}: SpaceArgs & { executionId: string }): Promise<ChildWorkflowExecutionItem[] | undefined> => {
  const response = await apiClient.get<ChildWorkflowExecutionItem[]>(
    spaceUrl(`api/workflows/executions/${executionId}/children`, spaceId),
    { headers: { ...headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
  );
  if (isTransientStatus(response.statusCode)) {
    return undefined;
  }
  expectStatus(`Read the children of execution ${executionId}`, response);
  return response.body;
};

/** Steps per page of the `/steps` route: its default and its maximum, so a run needs the fewest pages. */
export const STEPS_PAGE_SIZE = 1_000;

/** How many consecutive polls may read fewer steps than the route counts before the walk fails. */
export const SHORT_STEP_READ_POLLS = 5;

/**
 * Every step of the execution, through every page of `/steps`: the route pages its answer and
 * caps the page size, so one read of a longer run would miss its last steps. Returns `undefined`
 * while a page answers a transient status. A page that adds nothing before `total` is reached is a
 * short read: the route counts the step ids of the execution and leaves out the ids whose document
 * it cannot find, and a running execution writes both in parallel. With `shortReadCounts` it also
 * returns `undefined`, until `SHORT_STEP_READ_POLLS` consecutive short reads of the execution.
 * Without it the first short read fails, as nothing would bound the wait.
 */
export const readSteps = async ({
  apiClient,
  headers,
  spaceId,
  executionId,
  shortReadCounts,
}: SpaceArgs & {
  executionId: string;
  shortReadCounts?: Map<string, number>;
}): Promise<EsWorkflowStepExecution[] | undefined> => {
  const steps: EsWorkflowStepExecution[] = [];
  for (let page = 1; ; page++) {
    const response = await apiClient.get<WorkflowStepExecutionListDto>(
      spaceUrl(
        `api/workflows/executions/${executionId}/steps?page=${page}&size=${STEPS_PAGE_SIZE}`,
        spaceId
      ),
      { headers: { ...headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
    );
    if (isTransientStatus(response.statusCode)) {
      return undefined;
    }
    expectStatus(`Read page ${page} of the steps of execution ${executionId}`, response);
    const { total } = response.body;
    if (steps.length + response.body.results.length >= total) {
      shortReadCounts?.delete(executionId);
      return [...steps, ...response.body.results];
    }
    if (response.body.results.length === 0) {
      const count = (shortReadCounts?.get(executionId) ?? 0) + 1;
      shortReadCounts?.set(executionId, count);
      if (shortReadCounts && count < SHORT_STEP_READ_POLLS) {
        return undefined;
      }
      throw new Error(
        `Read the steps of execution ${executionId}: page ${page} holds no step with ${total} expected and ${steps.length} read`
      );
    }
    steps.push(...response.body.results);
  }
};

/**
 * The runs an execution started through `workflow.executeAsync`, read from the step list and
 * then each async step's own route: the list leaves out input and output, and the child's
 * execution id is in the step's output (`output.executionId`), not in its state.
 */
const readAsyncChildren = async ({
  apiClient,
  headers,
  spaceId,
  executionId,
  shortReadCounts,
}: SpaceArgs & {
  executionId: string;
  shortReadCounts?: Map<string, number>;
}): Promise<string[] | undefined> => {
  const steps = await readSteps({ apiClient, headers, spaceId, executionId, shortReadCounts });
  if (!steps) {
    return undefined;
  }
  const asyncStepIds = steps
    .filter(({ stepType }) => stepType === WORKFLOW_EXECUTE_ASYNC_STEP_TYPE)
    .map(({ id }) => id);
  const children: string[] = [];
  for (const stepExecutionId of asyncStepIds) {
    const step = await apiClient.get<EsWorkflowStepExecution>(
      spaceUrl(`api/workflows/executions/${executionId}/step/${stepExecutionId}`, spaceId),
      { headers: { ...headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
    );
    if (isTransientStatus(step.statusCode)) {
      return undefined;
    }
    expectStatus(`Read the async step ${stepExecutionId} of execution ${executionId}`, step);
    const childId = (step.body.output as { executionId?: unknown } | undefined)?.executionId;
    if (typeof childId === 'string') {
      children.push(childId);
    }
  }
  return children;
};

/**
 * `readExecution` for a walk below `rootExecutionId`: the root is read as it is, and a child that
 * keeps answering 404 is reported missing through `ChildNotFoundError` instead of holding the walk
 * as transient.
 */
const readChainExecution = async ({
  executionId,
  rootExecutionId,
  notFoundCounts,
  ...space
}: SpaceArgs & {
  executionId: string;
  rootExecutionId: string;
  notFoundCounts?: Map<string, number>;
}): Promise<WorkflowExecutionDto | undefined> => {
  const response = await readExecutionStatus({ ...space, executionId });
  if (response.statusCode !== 404) {
    notFoundCounts?.delete(executionId);
    if (isTransientStatus(response.statusCode)) {
      return undefined;
    }
    expectStatus(`Read execution ${executionId}`, response);
    return response.body;
  }
  if (executionId === rootExecutionId || !notFoundCounts) {
    // Transient, like a 5xx: a run that was just started is not readable yet.
    return undefined;
  }
  const count = (notFoundCounts.get(executionId) ?? 0) + 1;
  notFoundCounts.set(executionId, count);
  if (count >= CHILD_NOT_FOUND_POLLS) {
    throw new ChildNotFoundError(executionId);
  }
  return undefined;
};

/**
 * Walks the tree below `rootExecutionId` once, breadth first. Each execution is read once.
 * Returns `undefined` when a read got a transient status or a short step list, as the trace would
 * then miss runs and could look settled.
 */
export const readChain = async ({
  rootExecutionId,
  notFoundCounts,
  shortReadCounts,
  ...space
}: SpaceArgs & {
  rootExecutionId: string;
  /** Counts, per run, its consecutive short step reads (`SHORT_STEP_READ_POLLS`); a poll passes it. */
  shortReadCounts?: Map<string, number>;
  /**
   * Counts, per run below the root, in how many consecutive walks the execution route answered
   * 404 for it. A child that was just started is not readable yet, so the first 404s are waited
   * out; once a run reaches `CHILD_NOT_FOUND_POLLS` the walk throws `ChildNotFoundError`.
   */
  notFoundCounts?: Map<string, number>;
}): Promise<ChainTrace | undefined> => {
  const nodes: ChainNode[] = [];
  const seen = new Set<string>();
  const queue: Array<{
    executionId: string;
    parentExecutionId?: string;
    invocation?: ChildInvocation;
  }> = [{ executionId: rootExecutionId }];
  while (queue.length > 0) {
    const next = queue.shift();
    if (next && !seen.has(next.executionId)) {
      seen.add(next.executionId);
      const execution = await readChainExecution({
        ...space,
        executionId: next.executionId,
        rootExecutionId,
        notFoundCounts,
      });
      if (!execution) {
        return undefined;
      }
      nodes.push({
        executionId: next.executionId,
        workflowId: execution.workflowId ?? 'unknown',
        status: execution.status,
        parentExecutionId: next.parentExecutionId,
        ...(next.invocation ? { invocation: next.invocation } : {}),
        startedAt: execution.startedAt,
        usage: execution.usage,
      });
      const children = await readChildren({ ...space, executionId: next.executionId });
      const asyncChildren = children
        ? await readAsyncChildren({ ...space, executionId: next.executionId, shortReadCounts })
        : undefined;
      if (!children || !asyncChildren) {
        return undefined;
      }
      for (const child of children) {
        queue.push({
          executionId: child.executionId,
          parentExecutionId: next.executionId,
          invocation: 'sync',
        });
      }
      for (const childId of asyncChildren) {
        queue.push({
          executionId: childId,
          parentExecutionId: next.executionId,
          invocation: 'async',
        });
      }
    }
  }
  return { rootExecutionId, nodes };
};

/** True for a run status that no longer changes: completed, failed, cancelled, skipped. */
export const isTerminalRunStatus = isTerminalStatus;

/** True when every run of the trace ended. */
export const isChainSettled = (trace: ChainTrace): boolean =>
  trace.nodes.length > 0 && trace.nodes.every(({ status }) => isTerminalStatus(status));

/** The runs of the trace that have not ended yet. */
export const runningNodes = (trace: ChainTrace): ChainNode[] =>
  trace.nodes.filter(({ status }) => !isTerminalStatus(status));

/**
 * Follows the chain from the root until `until` holds for the trace, or every run in it ended.
 * Only the root's own descendants are in the trace: a later scheduled run of the same worker is
 * another root and never appears.
 */
export const followChain = async ({
  rootExecutionId,
  timeoutMs,
  until,
  intervalMs = 2_000,
  onPoll,
  ...space
}: SpaceArgs & {
  rootExecutionId: string;
  timeoutMs: number;
  /** Stops the wait early, e.g. once a workflow of interest has run. Defaults to every run ended. */
  until?: (trace: ChainTrace) => boolean;
  intervalMs?: number;
  /** Runs before each poll of the wait, e.g. to answer the scripted model's pending call. */
  onPoll?: () => void | Promise<void>;
}): Promise<ChainTrace> => {
  const shortReadCounts = new Map<string, number>();
  return poll(
    `the chain of ${rootExecutionId} to settle`,
    async () => {
      const trace = await readChain({ ...space, rootExecutionId, shortReadCounts });
      if (!trace) {
        return undefined;
      }
      const settled = until ? until(trace) : isChainSettled(trace);
      return settled ? trace : undefined;
    },
    { timeoutMs, intervalMs, onPoll }
  );
};

/**
 * Whether `node` is the root of `trace` or was started, through any number of runs, by a run
 * that is: a walk up the parent links recorded in the trace.
 */
export const descendsFromRoot = (trace: ChainTrace, node: ChainNode): boolean => {
  const parents = new Map(
    trace.nodes.map(({ executionId, parentExecutionId }) => [executionId, parentExecutionId])
  );
  let cursor: ChainNode | undefined = node;
  for (let depth = 0; depth <= trace.nodes.length; depth++) {
    if (cursor.executionId === trace.rootExecutionId) {
      return true;
    }
    const parentId = parents.get(cursor.executionId);
    cursor = parentId ? trace.nodes.find(({ executionId }) => executionId === parentId) : undefined;
    if (!cursor) {
      return false;
    }
  }
  return false;
};

/**
 * The runs of the trace that are the root or its descendants. A later scheduled run of the same
 * worker is another root, so it is not among them.
 */
export const descendantsOfRoot = (trace: ChainTrace): ChainNode[] =>
  trace.nodes.filter((node) => descendsFromRoot(trace, node));

/** The runs of a workflow in the trace. */
export const runsOf = (trace: ChainTrace, workflowId: string): ChainNode[] =>
  trace.nodes.filter((node) => node.workflowId === workflowId);
