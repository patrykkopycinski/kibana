/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  isTerminalStatus,
  type ChildWorkflowExecutionItem,
  type WorkflowExecutionDto,
  type WorkflowExecutionListDto,
} from '@kbn/workflows';
import {
  expectStatus,
  isTransientStatus,
  poll,
  PUBLIC_API_HEADERS,
  spaceUrl,
  type SpaceArgs,
} from './api';

/** One run of the chain, with the run that started it. */
export interface ChainNode {
  executionId: string;
  workflowId: string;
  status: WorkflowExecutionDto['status'];
  parentExecutionId?: string;
  startedAt?: string;
  usage?: { inputTokens: number; outputTokens: number; cachedTokens?: number; totalTokens: number };
}

/** The root run and every run it started through `workflow.execute`, at any depth. */
export interface ChainTrace {
  rootExecutionId: string;
  nodes: ChainNode[];
}

const readExecution = async ({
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

/**
 * Walks the tree below `rootExecutionId` once, breadth first. Each execution is read once.
 * Returns `undefined` when a read got a transient status, as the trace would then miss runs
 * and could look settled.
 */
export const readChain = async ({
  rootExecutionId,
  ...space
}: SpaceArgs & { rootExecutionId: string }): Promise<ChainTrace | undefined> => {
  const nodes: ChainNode[] = [];
  const seen = new Set<string>();
  const queue: Array<{ executionId: string; parentExecutionId?: string }> = [
    { executionId: rootExecutionId },
  ];
  while (queue.length > 0) {
    const next = queue.shift();
    if (next && !seen.has(next.executionId)) {
      seen.add(next.executionId);
      const execution = await readExecution({ ...space, executionId: next.executionId });
      if (!execution) {
        return undefined;
      }
      nodes.push({
        executionId: next.executionId,
        workflowId: execution.workflowId ?? 'unknown',
        status: execution.status,
        parentExecutionId: next.parentExecutionId,
        startedAt: execution.startedAt,
        usage: execution.usage,
      });
      const children = await readChildren({ ...space, executionId: next.executionId });
      if (!children) {
        return undefined;
      }
      for (const child of children) {
        queue.push({ executionId: child.executionId, parentExecutionId: next.executionId });
      }
    }
  }
  return { rootExecutionId, nodes };
};

/**
 * The earliest run of `workflowId` started at or after `since`, or undefined while there is none.
 * A step of type `workflow.executeAsync` starts its workflow as a run of its own with no parent
 * link, so this is how a chain is rooted at the run such a step started.
 */
export const findRunStartedAfter = async ({
  apiClient,
  headers,
  spaceId,
  workflowId,
  since,
}: SpaceArgs & { workflowId: string; since: number }): Promise<ChainNode | undefined> => {
  const response = await apiClient.get<WorkflowExecutionListDto>(
    spaceUrl(`api/workflows/workflow/${workflowId}/executions`, spaceId),
    { headers: { ...headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
  );
  if (isTransientStatus(response.statusCode)) {
    return undefined;
  }
  expectStatus(`List the executions of ${workflowId}`, response);
  const first = response.body.results
    .filter(({ startedAt }) => Date.parse(startedAt) >= since)
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))[0];
  return first
    ? {
        executionId: first.id,
        workflowId,
        status: first.status,
        startedAt: first.startedAt,
        usage: first.usage,
      }
    : undefined;
};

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
}): Promise<ChainTrace> =>
  poll(
    `the chain of ${rootExecutionId} to settle`,
    async () => {
      const trace = await readChain({ ...space, rootExecutionId });
      if (!trace) {
        return undefined;
      }
      const settled = until
        ? until(trace)
        : trace.nodes.length > 0 && trace.nodes.every(({ status }) => isTerminalStatus(status));
      return settled ? trace : undefined;
    },
    { timeoutMs, intervalMs, onPoll }
  );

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
