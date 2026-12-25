/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { mkdtemp, readFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { SYSTEM_SECURITY_WORKER_IDS } from '@kbn/alertzero-common';
import type { ChainNode, ChainTrace } from './chain';
import {
  CHILD_NOT_FOUND_POLLS,
  SHORT_STEP_READ_POLLS,
  ChildNotFoundError,
  descendsFromRoot,
  descendantsOfRoot,
  followChain,
  isChainSettled,
  readChain,
  runningNodes,
  runsOf,
} from './chain';
import { buildRunRecord, writeRunRecord } from './run_record';
import { assertJourney } from './verdict';
import { ExecutionStatus } from '@kbn/workflows';
import { INTERNAL_V1_HEADERS, PollTimeoutError, poll } from './api';
import {
  readServiceAccount,
  startWorker,
  waitForChainToSettle,
  withWorker,
  FAILED_RUN_SETTLE_TIMEOUT_MS,
  CHAIN_SETTLE_TIMEOUT_MS,
  WORKER_SCHEDULE,
} from './worker';

const node = (workflowId: string, status: ChainNode['status'], totalTokens = 0): ChainNode => ({
  executionId: `${workflowId}-exec`,
  workflowId,
  status,
  usage: { inputTokens: totalTokens, outputTokens: 0, totalTokens },
});

const trace = (...nodes: ChainNode[]): ChainTrace => ({ rootExecutionId: 'root', nodes });

describe('assertJourney', () => {
  it('passes when reached ran to completion and skipped did not run', () => {
    const verdict = assertJourney(trace(node('a', ExecutionStatus.COMPLETED)), {
      reached: ['a'],
      skipped: ['b'],
    });
    expect(verdict).toEqual({
      workflows: { a: 'reached', b: 'skipped' },
      problems: [],
      passed: true,
    });
  });

  it('reports a missing workflow, an unexpected run and a run that did not complete', () => {
    const verdict = assertJourney(
      trace(node('b', ExecutionStatus.COMPLETED), node('c', ExecutionStatus.FAILED)),
      {
        reached: ['a', 'c'],
        skipped: ['b'],
      }
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.workflows).toEqual({ a: 'missing', c: 'missing', b: 'unexpected' });
    expect(verdict.problems).toHaveLength(3);
  });

  it('accepts only failed runs as failed_closed', () => {
    expect(
      assertJourney(trace(node('a', ExecutionStatus.FAILED)), { reached: [], failedClosed: ['a'] })
        .workflows.a
    ).toBe('failed_closed');
    expect(
      assertJourney(trace(node('a', ExecutionStatus.COMPLETED)), {
        reached: [],
        failedClosed: ['a'],
      }).passed
    ).toBe(false);
  });

  it('fails while a run is still open', () => {
    expect(assertJourney(trace(node('a', ExecutionStatus.RUNNING)), { reached: [] }).passed).toBe(
      false
    );
  });
});

describe('run record', () => {
  it('does not put a total cost on a partial trace, even an empty one', () => {
    const record = buildRunRecord(
      { rootExecutionId: 'unread', nodes: [] },
      { workflows: {}, problems: [], passed: false },
      {
        journey: 'j',
        scenarioId: 's',
        incidentId: 'i',
        gitSha: 'sha',
        modelPins: {},
        milestones: {},
        partialTrace: true,
      }
    );
    expect(record.totals.cost_usd).toBe('unattributed');
  });

  const verdict = assertJourney(trace(node('a', ExecutionStatus.COMPLETED, 100)), {
    reached: ['a'],
  });

  it('sums the segments and prices the tokens', () => {
    const record = buildRunRecord(
      trace(node('a', ExecutionStatus.COMPLETED, 100), node('b', ExecutionStatus.COMPLETED, 50)),
      verdict,
      {
        journey: 'j',
        scenarioId: 's',
        incidentId: 'i',
        gitSha: 'abc',
        modelPins: { model: 'scripted' },
        milestones: { seeded: '2026-01-01T00:00:00.000Z' },
        pricePerMTokens: { input: 1_000_000, output: 0 },
      }
    );
    expect(record.totals).toEqual({
      tokens: 150,
      cost_usd: 150,
      segments: 2,
      unattributed_segments: 0,
    });
    expect(record.segments[0].workflow_execution_id).toBe('a-exec');
    expect(record.quality.verdict).toBe(verdict);
  });

  const input = {
    journey: 'j',
    scenarioId: 's',
    incidentId: 'i',
    gitSha: 'abc',
    modelPins: {},
    milestones: {},
  };
  const price = { input: 1_000_000, output: 2_000_000, cached: 100_000 };
  const run = (workflowId: string, inputTokens?: number, cachedTokens?: number): ChainNode => ({
    ...node(workflowId, ExecutionStatus.COMPLETED),
    usage:
      inputTokens === undefined
        ? undefined
        : { inputTokens, outputTokens: 10, cachedTokens, totalTokens: inputTokens + 10 },
  });
  const modelWorkflow = 'system-security-floor-alert-analysis';

  it('records a model call without a price as unattributed, never 0', () => {
    const record = buildRunRecord(trace(run(modelWorkflow, 10)), verdict, input);
    expect(record.segments[0].cost_usd).toBe('unattributed');
    expect(record.totals).toMatchObject({ cost_usd: 'unattributed', unattributed_segments: 1 });
  });

  it('records a model-calling workflow without token usage as unattributed', () => {
    const record = buildRunRecord(trace(run(modelWorkflow)), verdict, {
      ...input,
      pricePerMTokens: price,
    });
    expect(record.segments[0].cost_usd).toBe('unattributed');
    expect(record.totals.cost_usd).toBe('unattributed');
  });

  it('records a segment that calls no model as 0, with or without a price', () => {
    const record = buildRunRecord(trace(run('system-resolve-proposal')), verdict, input);
    expect(record.segments[0].cost_usd).toBe(0);
    expect(record.totals).toMatchObject({ cost_usd: 0, unattributed_segments: 0 });
  });

  it('prices cached tokens, a subset of the input tokens, at the cached price', () => {
    const record = buildRunRecord(trace(run(modelWorkflow, 100, 60)), verdict, {
      ...input,
      pricePerMTokens: price,
    });
    // 40 fresh input + 10 output * 2 + 60 cached * 0.1
    expect(record.segments[0].cost_usd).toBeCloseTo(66);
  });

  it('records a hunt-execute run without usage as unattributed: its route calls the model', () => {
    const record = buildRunRecord(trace(run('system-security-hunt-execute')), verdict, {
      ...input,
      pricePerMTokens: { input: 1, output: 1 },
    });
    expect(record.segments[0].cost_usd).toBe('unattributed');
    expect(record.totals).toMatchObject({ cost_usd: 'unattributed', unattributed_segments: 1 });
  });

  it('leaves cached tokens without a cached price unattributed', () => {
    const record = buildRunRecord(trace(run(modelWorkflow, 100, 60)), verdict, {
      ...input,
      pricePerMTokens: { input: 1, output: 1 },
    });
    expect(record.segments[0].cost_usd).toBe('unattributed');
  });

  const withCacheWrite = (): ChainNode => ({
    ...run(modelWorkflow, 100, 60),
    usage: {
      inputTokens: 100,
      outputTokens: 10,
      cachedTokens: 60,
      cacheWriteTokens: 30,
      totalTokens: 110,
    },
  });

  it('prices cache writes, also a subset of the input tokens, at the cache-write price', () => {
    const record = buildRunRecord(trace(withCacheWrite()), verdict, {
      ...input,
      pricePerMTokens: { ...price, cacheWrite: 3_000_000 },
    });
    // 10 fresh input + 10 output * 2 + 60 cached * 0.1 + 30 written * 3
    expect(record.segments[0].cost_usd).toBeCloseTo(126);
    expect(record.segments[0].tokens.cache_write).toBe(30);
  });

  it('leaves cache writes without a cache-write price unattributed', () => {
    const record = buildRunRecord(trace(withCacheWrite()), verdict, {
      ...input,
      pricePerMTokens: price,
    });
    expect(record.segments[0].cost_usd).toBe('unattributed');
  });

  it('leaves usage above the long-context boundary unattributed', () => {
    const record = buildRunRecord(trace(run(modelWorkflow, 101)), verdict, {
      ...input,
      pricePerMTokens: { ...price, maxInputTokens: 100 },
    });
    expect(record.segments[0].cost_usd).toBe('unattributed');
  });

  it('counts shared usage once, and a run known to have called no model as 0', () => {
    const summaryRun = (id: string, noModelCall?: string): ChainNode => ({
      executionId: id,
      workflowId: 'system-alertzero-investigation-summary',
      status: ExecutionStatus.CANCELLED,
      noModelCall,
    });
    const record = buildRunRecord(
      trace(summaryRun('a'), summaryRun('b'), summaryRun('c', 'never started')),
      verdict,
      {
        journey: 'j',
        scenarioId: 's',
        incidentId: 'i',
        gitSha: 'abc',
        modelPins: {},
        milestones: {},
        pricePerMTokens: { input: 1_000_000, output: 0 },
        sharedUsage: {
          executionIds: ['a', 'b'],
          usage: { inputTokens: 7, outputTokens: 0, totalTokens: 7 },
        },
      }
    );
    expect(record.totals).toEqual({
      tokens: 7,
      cost_usd: 7,
      segments: 3,
      unattributed_segments: 0,
      shared_usage: { segments: 2, tokens: 7, cost_usd: 7 },
    });
  });

  it('writes the record to <dir>/<journey>-<run_id>.json', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'az-journey-'));
    const { record, file } = await writeRunRecord(
      trace(node('a', ExecutionStatus.COMPLETED)),
      verdict,
      {
        dir,
        journey: 'j',
        scenarioId: 's',
        incidentId: 'i',
        gitSha: 'abc',
        modelPins: {},
        milestones: {},
      }
    );
    expect(file).toBe(path.join(dir, `j-${record.run_id}.json`));
    expect(JSON.parse(await readFile(file, 'utf8')).run_id).toBe(record.run_id);
  });
});

describe('chain', () => {
  it('selects the runs of one workflow', () => {
    const t = trace(
      node('a', ExecutionStatus.COMPLETED),
      node('b', ExecutionStatus.COMPLETED),
      node('a', ExecutionStatus.FAILED)
    );
    expect(runsOf(t, 'a')).toHaveLength(2);
  });

  it('keeps the root and every run below it, and leaves out a run that is another root', () => {
    const t = trace(
      { ...node('worker', ExecutionStatus.COMPLETED), executionId: 'root' },
      { ...node('child', ExecutionStatus.COMPLETED), executionId: 'c1', parentExecutionId: 'root' },
      {
        ...node('grandchild', ExecutionStatus.COMPLETED),
        executionId: 'c2',
        parentExecutionId: 'c1',
      },
      { ...node('worker', ExecutionStatus.COMPLETED), executionId: 'later-scheduled-run' }
    );
    expect(descendantsOfRoot(t).map(({ executionId }) => executionId)).toEqual([
      'root',
      'c1',
      'c2',
    ]);
    expect(descendsFromRoot(t, t.nodes[3])).toBe(false);
  });
});

/**
 * An execution of the fake API. `asyncChildren` are the runs its `workflow.executeAsync` steps
 * started; `syncChildren` the runs its `workflow.execute` steps wait for.
 */
interface FakeExecution {
  workflowId: string;
  status: ExecutionStatus;
  asyncChildren?: string[];
  syncChildren?: string[];
}

/** One `workflow.executeAsync` step of the fake API, and the child its output names. */
interface FakeAsyncStep {
  id: string;
  parent: string;
  childId: string;
}

interface ChainApiFailures {
  failChildrenOf?: string;
  failStepsOf?: string;
  failStep?: string;
  /** Serves `/steps` in pages of this size, as the real route does; `undefined` is one page. */
  stepsPageSize?: number;
  /** The execution route answers 404 for this run. */
  missingExecution?: string;
  /**
   * The next `reads` walks of the steps of `of` find no document for its last step: the real route
   * leaves it out of `results` and still counts its id in `total`.
   */
  shortSteps?: { of: string; reads: number };
}

type ChainApiClient = Parameters<typeof readChain>[0]['apiClient'] & { stepRequests: string[] };

/** The page as the route gives it while the document of the `last` step is missing. */
const leaveOutLast = <T>(
  page: T[],
  { last, shortSteps }: { last: T; shortSteps?: { reads: number } }
): T[] => {
  if (!shortSteps || shortSteps.reads <= 0) {
    return page;
  }
  const results = page.filter((step) => step !== last);
  // The walk ends on the first page that holds nothing.
  if (results.length === 0) {
    shortSteps.reads -= 1;
  }
  return results;
};

/**
 * An apiClient that answers the workflow routes the chain reads with what each route really
 * returns (`workflows_management/server/api`): `/children` lists only the `workflow.execute`
 * children, with step metadata; `/steps` lists the run's step metadata without input or
 * output; `/step/{stepExecutionId}` returns that step with its output, and 404 for a step of
 * another run; the execution route returns the run. A step of the fake API that is not an
 * async step answers 404 on its own route, like a `workflow.execute` step would.
 */
const chainApiClient = (
  executions: Record<string, FakeExecution>,
  {
    failChildrenOf,
    failStepsOf,
    failStep,
    stepsPageSize,
    missingExecution,
    shortSteps,
  }: ChainApiFailures = {}
): ChainApiClient => {
  const asyncSteps: FakeAsyncStep[] = Object.entries(executions).flatMap(([parent, execution]) =>
    (execution.asyncChildren ?? []).map((childId, index) => ({
      id: `${parent}-async-${index}`,
      parent,
      childId,
    }))
  );
  const stepRequests: string[] = [];
  const client = {
    get: async (url: string) => {
      const publicUrl = url.replace(/^\/s\/[^/]+\//, '');
      const base = 'api/workflows/executions/';
      if (!publicUrl.startsWith(base)) {
        return { statusCode: 404, body: {} };
      }
      const [rest, query = ''] = publicUrl.slice(base.length).split('?');
      const [executionId, part, stepExecutionId] = rest.split('/');
      const execution = executions[executionId];
      if (part === 'children') {
        if (!execution) {
          return {
            statusCode: 500,
            body: { message: `Workflow execution not found: ${executionId}` },
          };
        }
        return executionId === failChildrenOf
          ? { statusCode: 503, body: {} }
          : {
              statusCode: 200,
              body: (execution.syncChildren ?? []).map((childId) => ({
                executionId: childId,
                workflowId: executions[childId]?.workflowId ?? '',
                status: executions[childId]?.status ?? ExecutionStatus.PENDING,
                stepExecutions: [],
              })),
            };
      }
      if (part === 'steps') {
        if (executionId === failStepsOf) {
          return { statusCode: 503, body: {} };
        }
        stepRequests.push(url);
        const own = asyncSteps.filter(({ parent }) => parent === executionId);
        const page = Number(new URLSearchParams(query).get('page') ?? 1);
        const size = stepsPageSize ?? own.length;
        const results = leaveOutLast(own.slice((page - 1) * size, page * size), {
          last: own[own.length - 1],
          shortSteps: shortSteps?.of === executionId ? shortSteps : undefined,
        });
        return {
          statusCode: 200,
          body: {
            page,
            size,
            total: own.length,
            results: results.map(({ id }) => ({
              id,
              stepType: 'workflow.executeAsync',
              status: ExecutionStatus.COMPLETED,
              // The list never carries input or output.
            })),
          },
        };
      }
      if (part === 'step') {
        const step = asyncSteps.find(({ id }) => id === stepExecutionId);
        if (!step || step.parent !== executionId) {
          return { statusCode: 404, body: {} };
        }
        return stepExecutionId === failStep
          ? { statusCode: 503, body: {} }
          : {
              statusCode: 200,
              body: {
                id: step.id,
                stepType: 'workflow.executeAsync',
                output: { workflowId: 'wf', executionId: step.childId, awaited: false },
              },
            };
      }
      if (executionId === missingExecution) {
        return { statusCode: 404, body: {} };
      }
      if (!execution) {
        return { statusCode: 404, body: {} };
      }
      return {
        statusCode: 200,
        body: { workflowId: execution.workflowId, status: execution.status },
      };
    },
  } as unknown as ChainApiClient;
  return Object.assign(client, { stepRequests });
};

describe('chain reads', () => {
  it('reads the root and every run below it', async () => {
    const read = await readChain({
      apiClient: chainApiClient({
        root: { workflowId: 'wf-root', status: ExecutionStatus.COMPLETED, syncChildren: ['child'] },
        child: { workflowId: 'wf-child', status: ExecutionStatus.COMPLETED },
      }),
      headers: {},
      spaceId: 'space',
      rootExecutionId: 'root',
    });
    expect(read?.nodes.map(({ executionId }) => executionId)).toEqual(['root', 'child']);
  });

  it('follows an async child two levels down, and says how each run was started', async () => {
    const read = await readChain({
      apiClient: chainApiClient({
        root: {
          workflowId: 'wf-root',
          status: ExecutionStatus.COMPLETED,
          asyncChildren: ['batch'],
        },
        batch: {
          workflowId: 'wf-batch',
          status: ExecutionStatus.RUNNING,
          asyncChildren: ['analysis'],
          syncChildren: ['gate'],
        },
        analysis: { workflowId: 'wf-analysis', status: ExecutionStatus.RUNNING },
        gate: { workflowId: 'wf-gate', status: ExecutionStatus.COMPLETED },
      }),
      headers: {},
      spaceId: 'space',
      rootExecutionId: 'root',
    });
    expect(
      read?.nodes.map(({ executionId, parentExecutionId, invocation }) => [
        executionId,
        parentExecutionId,
        invocation,
      ])
    ).toEqual([
      ['root', undefined, undefined],
      ['batch', 'root', 'async'],
      ['gate', 'batch', 'sync'],
      ['analysis', 'batch', 'async'],
    ]);
  });

  it('returns no trace when a read is transient, so a missing run never looks settled', async () => {
    const executions = {
      root: { workflowId: 'wf-root', status: ExecutionStatus.COMPLETED, asyncChildren: ['batch'] },
      batch: { workflowId: 'wf-batch', status: ExecutionStatus.COMPLETED },
    };
    const args = { headers: {}, spaceId: 'space', rootExecutionId: 'root' };
    await expect(
      readChain({ ...args, apiClient: chainApiClient(executions, { failChildrenOf: 'root' }) })
    ).resolves.toBeUndefined();
    await expect(
      readChain({ ...args, apiClient: chainApiClient(executions, { failStepsOf: 'root' }) })
    ).resolves.toBeUndefined();
    await expect(
      readChain({
        ...args,
        apiClient: chainApiClient(executions, { failStep: 'root-async-0' }),
      })
    ).resolves.toBeUndefined();
  });

  it('is not settled while an async child runs, though the root has completed', async () => {
    const executions: Record<string, FakeExecution> = {
      root: { workflowId: 'wf-root', status: ExecutionStatus.COMPLETED, asyncChildren: ['batch'] },
      batch: { workflowId: 'wf-batch', status: ExecutionStatus.RUNNING },
    };
    const args = { headers: {}, spaceId: 'space', rootExecutionId: 'root' };
    const running = await readChain({ ...args, apiClient: chainApiClient(executions) });
    expect(running && isChainSettled(running)).toBe(false);
    expect(running && runningNodes(running).map(({ executionId }) => executionId)).toEqual([
      'batch',
    ]);

    executions.batch.status = ExecutionStatus.COMPLETED;
    const settled = await readChain({ ...args, apiClient: chainApiClient(executions) });
    expect(settled && isChainSettled(settled)).toBe(true);
  });

  it('reads every page of the steps, and fails when a page adds no step before total', async () => {
    const executions = {
      root: {
        workflowId: 'wf-root',
        status: ExecutionStatus.COMPLETED,
        asyncChildren: ['a', 'b', 'c'],
      },
      a: { workflowId: 'wf', status: ExecutionStatus.COMPLETED },
      b: { workflowId: 'wf', status: ExecutionStatus.COMPLETED },
      c: { workflowId: 'wf', status: ExecutionStatus.COMPLETED },
    };
    const paged = chainApiClient(executions, { stepsPageSize: 2 });
    const read = await readChain({
      apiClient: paged,
      headers: {},
      spaceId: 'space',
      rootExecutionId: 'root',
    });
    expect(read?.nodes.map(({ executionId }) => executionId)).toEqual(['root', 'a', 'b', 'c']);
    expect(paged.stepRequests.filter((url) => url.includes('/root/'))).toEqual([
      '/s/space/api/workflows/executions/root/steps?page=1&size=1000',
      '/s/space/api/workflows/executions/root/steps?page=2&size=1000',
    ]);
  });

  it('fails the steps read when a page is empty before total is reached', async () => {
    const apiClient = chainApiClient(
      { root: { workflowId: 'wf-root', status: ExecutionStatus.COMPLETED } },
      { stepsPageSize: 2 }
    );
    const lying = {
      get: async (url: string) => {
        const response = await apiClient.get(url);
        return url.includes('/steps?')
          ? { ...response, body: { ...response.body, total: 5 } }
          : response;
      },
    } as unknown as ChainApiClient;
    await expect(
      readChain({ apiClient: lying, headers: {}, spaceId: 'space', rootExecutionId: 'root' })
    ).rejects.toThrow('Read the steps of execution root: page 1 holds no step with 5 expected');
  });

  describe('a short step read', () => {
    const executions = {
      root: {
        workflowId: 'wf-root',
        status: ExecutionStatus.COMPLETED,
        asyncChildren: ['a', 'b'],
      },
      a: { workflowId: 'wf', status: ExecutionStatus.COMPLETED },
      b: { workflowId: 'wf', status: ExecutionStatus.COMPLETED },
    };
    const args = { headers: {}, spaceId: 'space', rootExecutionId: 'root' };
    const short = 'page 2 holds no step with 2 expected and 1 read';

    it('is waited out, and the next full read gives the full trace', async () => {
      const apiClient = chainApiClient(executions, { shortSteps: { of: 'root', reads: 1 } });
      const shortReadCounts = new Map<string, number>();
      await expect(readChain({ ...args, apiClient, shortReadCounts })).resolves.toBeUndefined();
      const read = await readChain({ ...args, apiClient, shortReadCounts });
      expect(read?.nodes.map(({ executionId }) => executionId)).toEqual(['root', 'a', 'b']);
    });

    it('is waited out by followChain', async () => {
      const apiClient = chainApiClient(executions, { shortSteps: { of: 'root', reads: 1 } });
      const followed = await followChain({ ...args, apiClient, timeoutMs: 2_000, intervalMs: 1 });
      expect(followed.nodes).toHaveLength(3);
    });

    it('fails once it lasted SHORT_STEP_READ_POLLS polls', async () => {
      const apiClient = chainApiClient(executions, { shortSteps: { of: 'root', reads: 100 } });
      const shortReadCounts = new Map<string, number>();
      for (let index = 1; index < SHORT_STEP_READ_POLLS; index++) {
        await expect(readChain({ ...args, apiClient, shortReadCounts })).resolves.toBeUndefined();
      }
      await expect(readChain({ ...args, apiClient, shortReadCounts })).rejects.toThrow(short);
      await expect(
        followChain({ ...args, apiClient, timeoutMs: 2_000, intervalMs: 1 })
      ).rejects.toThrow(short);
    });

    it('is counted anew after a full read', async () => {
      const shortSteps = { of: 'root', reads: 0 };
      const apiClient = chainApiClient(executions, { shortSteps });
      const shortReadCounts = new Map<string, number>();
      for (let round = 0; round < 2; round++) {
        shortSteps.reads = SHORT_STEP_READ_POLLS - 1;
        for (let index = 1; index < SHORT_STEP_READ_POLLS; index++) {
          await expect(readChain({ ...args, apiClient, shortReadCounts })).resolves.toBeUndefined();
        }
        await expect(readChain({ ...args, apiClient, shortReadCounts })).resolves.toBeDefined();
      }
    });
  });

  it('stops waiting for a child that keeps answering 404, and names it', async () => {
    const executions = {
      root: {
        workflowId: 'wf-root',
        status: ExecutionStatus.COMPLETED,
        asyncChildren: ['purged'],
      },
    };
    const apiClient = chainApiClient(executions);
    const notFoundCounts = new Map<string, number>();
    for (let pollIndex = 0; pollIndex < CHILD_NOT_FOUND_POLLS - 1; pollIndex++) {
      await expect(
        readChain({
          apiClient,
          headers: {},
          spaceId: 'space',
          rootExecutionId: 'root',
          notFoundCounts,
        })
      ).resolves.toBeUndefined();
    }
    await expect(
      readChain({
        apiClient,
        headers: {},
        spaceId: 'space',
        rootExecutionId: 'root',
        notFoundCounts,
      })
    ).rejects.toBeInstanceOf(ChildNotFoundError);
    await expect(
      readChain({
        apiClient,
        headers: {},
        spaceId: 'space',
        rootExecutionId: 'root',
        notFoundCounts,
      })
    ).rejects.toThrow('Execution purged answered 404');
    // Without the counts the 404 stays transient, as for a run that is not readable yet.
    await expect(
      readChain({ apiClient, headers: {}, spaceId: 'space', rootExecutionId: 'root' })
    ).resolves.toBeUndefined();
  });

  it('followChain resolves once the async child ends, and keeps a scheduled sibling root out', async () => {
    const executions: Record<string, FakeExecution> = {
      root: { workflowId: 'wf-root', status: ExecutionStatus.COMPLETED, asyncChildren: ['batch'] },
      batch: { workflowId: 'wf-batch', status: ExecutionStatus.RUNNING },
      'later-scheduled-run': {
        workflowId: 'wf-root',
        status: ExecutionStatus.RUNNING,
        asyncChildren: ['other-batch'],
      },
      'other-batch': { workflowId: 'wf-batch', status: ExecutionStatus.RUNNING },
    };
    let reads = 0;
    const apiClient = chainApiClient(executions);
    const follow = await followChain({
      apiClient: {
        get: (url: string) => {
          reads += 1;
          if (reads > 3) {
            executions.batch.status = ExecutionStatus.COMPLETED;
          }
          return apiClient.get(url);
        },
      } as unknown as Parameters<typeof readChain>[0]['apiClient'],
      headers: {},
      spaceId: 'space',
      rootExecutionId: 'root',
      timeoutMs: 2_000,
      intervalMs: 10,
    });
    expect(reads).toBeGreaterThan(3);
    expect(follow.nodes.map(({ executionId }) => executionId)).toEqual(['root', 'batch']);
    expect(descendantsOfRoot(follow)).toStrictEqual(follow.nodes);
  });
});

describe('withWorker settle wait', () => {
  const WORKER_ID = 'system-security-floor-alert-triage';
  const WORKFLOW_ID = `${WORKER_ID}-space`;

  /**
   * An apiClient for `withWorker`: the worker routes answer as the real ones do (list, PATCH,
   * a per-workflow execution list with one run), the chain routes come from `chainApiClient`,
   * and the security routes accept the account's create and delete. Every request is recorded
   * with the order it came in.
   */
  const workerApiClient = (
    executions: Record<string, FakeExecution>,
    firstExecutionId = 'exec-1',
    failures: ChainApiFailures = {}
  ) => {
    const chain = chainApiClient(executions, failures);
    const requests: string[] = [];
    const apiClient = {
      get: (url: string) => {
        requests.push(`GET ${url}`);
        if (url.includes('/internal/alertzero/workers')) {
          return Promise.resolve({
            statusCode: 200,
            body: { workers: [{ id: WORKER_ID, enabled: true, settingsRevision: 1 }] },
          });
        }
        if (url.includes(`/api/workflows/workflow/${WORKFLOW_ID}/executions`)) {
          return Promise.resolve({
            statusCode: 200,
            body: {
              results: [{ id: firstExecutionId, startedAt: new Date().toISOString() }],
              total: 1,
              page: 1,
            },
          });
        }
        return chain.get(url);
      },
      patch: (url: string) => {
        requests.push(`PATCH ${url}`);
        return Promise.resolve({ statusCode: 200, body: { id: WORKER_ID, enabled: false } });
      },
      post: (url: string) => {
        requests.push(`POST ${url}`);
        return Promise.resolve({ statusCode: 200, body: { id: 'sa-1' } });
      },
      delete: (url: string) => {
        requests.push(`DELETE ${url}`);
        return Promise.resolve({ statusCode: 200, body: {} });
      },
    } as unknown as Parameters<typeof withWorker>[0]['apiClient'] & ChainApiClient;
    return { apiClient, requests };
  };

  /** The teardown's requests: the last PATCH (disable) and the DELETE, after the enable PATCH. */
  const teardown = (requests: string[]) => requests.slice(-2);

  it('waits for an async child of the first run to end before the worker and the account go', async () => {
    const executions: Record<string, FakeExecution> = {
      'exec-1': {
        workflowId: WORKFLOW_ID,
        status: ExecutionStatus.COMPLETED,
        asyncChildren: ['batch'],
      },
      batch: { workflowId: 'batch', status: ExecutionStatus.RUNNING },
    };
    const { apiClient, requests } = workerApiClient(executions);
    const batchReads = () =>
      requests.filter((r) => r.endsWith('/api/workflows/executions/batch?includeOutput=false'));
    const counting = {
      ...apiClient,
      get: (url: string, options: unknown) => {
        const answer = apiClient.get(url, options as never);
        // The child ends on its second read, so the first poll sees it running.
        if (batchReads().length >= 2) {
          executions.batch.status = ExecutionStatus.COMPLETED;
        }
        return answer;
      },
    } as unknown as Parameters<typeof withWorker>[0]['apiClient'];

    await withWorker(
      {
        apiClient: counting,
        headers: { ...INTERNAL_V1_HEADERS },
        spaceId: 'space',
        workerId: WORKER_ID,
        timeoutMs: 1_000,
        settleIntervalMs: 10,
      },
      async () => undefined
    );
    expect(batchReads().length).toBeGreaterThanOrEqual(2);
    // The worker and the account go only after the last read that found the child running.
    const order = teardown(requests);
    expect(order).toEqual([
      `PATCH /s/space/internal/alertzero/workers/${WORKER_ID}`,
      'DELETE /internal/security/service_account/sa-1?force=true',
    ]);
    expect(requests.lastIndexOf(order[0])).toBeGreaterThan(
      requests.lastIndexOf(batchReads()[batchReads().length - 1])
    );
  });

  it('waits out a short step read in the settle wait', async () => {
    const shortSteps = { of: 'exec-1', reads: 1 };
    const { apiClient, requests } = workerApiClient(
      {
        'exec-1': {
          workflowId: WORKFLOW_ID,
          status: ExecutionStatus.COMPLETED,
          asyncChildren: ['batch'],
        },
        batch: { workflowId: 'batch', status: ExecutionStatus.COMPLETED },
      },
      'exec-1',
      { shortSteps }
    );
    await withWorker(
      {
        apiClient,
        headers: {},
        spaceId: 'space',
        workerId: WORKER_ID,
        timeoutMs: 1_000,
        settleIntervalMs: 1,
      },
      async () => undefined
    );
    expect(shortSteps.reads).toBe(0);
    expect(teardown(requests)[1]).toContain('DELETE /internal/security/service_account/sa-1');
  });

  it('tears down anyway after the settle timeout, naming the runs still open', async () => {
    const logged: string[] = [];
    const log = (message: string) => logged.push(message);
    const { apiClient, requests } = workerApiClient({
      'exec-1': {
        workflowId: WORKFLOW_ID,
        status: ExecutionStatus.COMPLETED,
        asyncChildren: ['batch'],
      },
      batch: { workflowId: 'batch', status: ExecutionStatus.RUNNING },
    });
    await withWorker(
      {
        apiClient,
        headers: { ...INTERNAL_V1_HEADERS },
        spaceId: 'space',
        workerId: WORKER_ID,
        timeoutMs: 1_000,
        settleTimeoutMs: 50,
        settleIntervalMs: 10,
        log,
      },
      async () => undefined
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('batch (batch, running)');
    expect(teardown(requests)).toHaveLength(2);
  });

  it('skips the wait when settleTimeoutMs is 0, and still tears down when run throws', async () => {
    const { apiClient, requests } = workerApiClient({
      'exec-1': {
        workflowId: WORKFLOW_ID,
        status: ExecutionStatus.COMPLETED,
        asyncChildren: ['batch'],
      },
      batch: { workflowId: 'batch', status: ExecutionStatus.RUNNING },
    });
    await expect(
      withWorker(
        {
          apiClient,
          headers: { ...INTERNAL_V1_HEADERS },
          spaceId: 'space',
          workerId: WORKER_ID,
          timeoutMs: 1_000,
          settleTimeoutMs: 0,
        },
        async () => {
          throw new Error('the test failed');
        }
      )
    ).rejects.toThrow('the test failed');
    expect(requests.some((r) => r.includes('/step/'))).toBe(false);
    expect(teardown(requests)).toHaveLength(2);
  });

  it('caps the wait at FAILED_RUN_SETTLE_TIMEOUT_MS when run throws, then disables and deletes', async () => {
    jest.useFakeTimers();
    try {
      const logged: string[] = [];
      const log = (message: string) => logged.push(message);
      const { apiClient, requests } = workerApiClient({
        'exec-1': {
          workflowId: WORKFLOW_ID,
          status: ExecutionStatus.COMPLETED,
          asyncChildren: ['batch'],
        },
        batch: { workflowId: 'batch', status: ExecutionStatus.RUNNING },
      });
      const outcome = withWorker(
        {
          apiClient,
          headers: { ...INTERNAL_V1_HEADERS },
          spaceId: 'space',
          workerId: WORKER_ID,
          timeoutMs: 1_000,
          log,
        },
        async () => {
          throw new Error('the test failed');
        }
      ).catch((error: unknown) => error);
      // The teardown has not run while the capped wait is still inside its bound ...
      await jest.advanceTimersByTimeAsync(FAILED_RUN_SETTLE_TIMEOUT_MS - 1_000);
      expect(requests.filter((r) => r.startsWith('PATCH'))).toHaveLength(1);
      expect(requests.some((r) => r.startsWith('DELETE'))).toBe(false);
      // ... and has by the time the bound is passed, well before the 90s success default.
      await jest.advanceTimersByTimeAsync(11_000);
      expect(await outcome).toMatchObject({ message: 'the test failed' });
      expect(CHAIN_SETTLE_TIMEOUT_MS).toBeGreaterThan(FAILED_RUN_SETTLE_TIMEOUT_MS + 10_000);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain(`did not settle in ${FAILED_RUN_SETTLE_TIMEOUT_MS}ms`);
      expect(teardown(requests)).toEqual([
        `PATCH /s/space/internal/alertzero/workers/${WORKER_ID}`,
        'DELETE /internal/security/service_account/sa-1?force=true',
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('ends the wait at once when a child keeps answering 404, logging its id', async () => {
    const logged: string[] = [];
    const log = (message: string) => logged.push(message);
    const { apiClient } = workerApiClient({
      'exec-1': {
        workflowId: WORKFLOW_ID,
        status: ExecutionStatus.COMPLETED,
        asyncChildren: ['purged'],
      },
    });
    const startedAt = Date.now();
    await expect(
      waitForChainToSettle({
        apiClient,
        headers: {},
        spaceId: 'space',
        started: {
          executionId: 'exec-1',
          serviceAccountId: 'sa-1',
          firstExecutionMs: 0,
          workflowId: WORKFLOW_ID,
        },
        timeoutMs: 60_000,
        intervalMs: 10,
        log,
      })
    ).resolves.toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('lost the run purged');
  });

  it('poll throws PollTimeoutError, whose message still starts with "Timed out"', async () => {
    const timeout = await poll('nothing', async () => undefined, {
      timeoutMs: 10,
      intervalMs: 5,
    }).catch((error: unknown) => error);
    expect(timeout).toBeInstanceOf(PollTimeoutError);
    expect((timeout as Error).message).toMatch(/^Timed out after 10ms waiting for nothing$/);
  });

  it('waitForChainToSettle resolves once the chain is terminal', async () => {
    const { apiClient } = workerApiClient({
      'exec-1': { workflowId: WORKFLOW_ID, status: ExecutionStatus.COMPLETED },
    });
    await expect(
      waitForChainToSettle({
        apiClient,
        headers: {},
        spaceId: 'space',
        started: {
          executionId: 'exec-1',
          serviceAccountId: 'sa-1',
          firstExecutionMs: 0,
          workflowId: WORKFLOW_ID,
        },
        timeoutMs: 1_000,
        intervalMs: 10,
      })
    ).resolves.toBeUndefined();
  });
});

describe('WORKER_SCHEDULE', () => {
  it('declares every worker, and no scheduleInterval for forensics and hunt', () => {
    expect(Object.keys(WORKER_SCHEDULE).sort()).toEqual([...SYSTEM_SECURITY_WORKER_IDS].sort());
    expect(WORKER_SCHEDULE['system-security-forensics-endpoint-analysis'].scheduleInterval).toBe(
      false
    );
    expect(WORKER_SCHEDULE['system-security-hunt-continuous-threat-hunt'].scheduleInterval).toBe(
      false
    );
    expect(WORKER_SCHEDULE['system-security-floor-alert-triage'].scheduleInterval).toBe(true);
  });
});

/**
 * The API version each kind of route is registered at, as the server refuses a request that
 * carries another one: the workflow routes are public (`2023-10-31`), the AlertZero worker route
 * is internal (`1`). A request without the header gets the route's only version.
 */
const versionAcceptedBy = (url: string): string | undefined =>
  url.includes('/api/workflows/')
    ? '2023-10-31'
    : url.includes('/internal/alertzero/')
      ? '1'
      : undefined;

interface Recorded {
  method: string;
  url: string;
  headers: Record<string, string>;
}

/**
 * An apiClient that answers each route the worker start goes through with the body that route
 * returns, refuses a request whose version header is not the one the route is registered at, and
 * records every request it was asked.
 */
const recordingApiClient = (requests: Recorded[], workerId: string) => {
  const answer = (
    method: string,
    url: string,
    headers: Record<string, string>,
    okBody: unknown
  ) => {
    requests.push({ method, url, headers });
    const accepted = versionAcceptedBy(url);
    const sent = headers['elastic-api-version'];
    return accepted !== undefined && sent !== undefined && sent !== accepted
      ? {
          statusCode: 400,
          body: {
            statusCode: 400,
            error: 'Bad Request',
            message: `Invalid version. Received "${sent}", expected a valid date string formatted as YYYY-MM-DD.`,
          },
        }
      : { statusCode: 200, body: okBody };
  };
  const bodyFor = (url: string) => {
    if (url.includes('/internal/alertzero/workers')) {
      return { workers: [{ id: workerId, enabled: false, settingsRevision: 1 }] };
    }
    return {
      results: [{ id: 'exec-1', startedAt: new Date().toISOString() }],
      total: 1,
      page: 1,
    };
  };
  return {
    get: (url: string, options: { headers: Record<string, string> }) =>
      answer('GET', url, options.headers, bodyFor(url)),
    patch: (url: string, options: { headers: Record<string, string> }) =>
      answer('PATCH', url, options.headers, { id: workerId, enabled: true }),
  } as unknown as Parameters<typeof startWorker>[0]['apiClient'];
};

describe('service account teardown', () => {
  const accountApiClient = (statusCode: number) =>
    ({
      get: async () => ({ statusCode, body: statusCode === 200 ? { id: 'sa-1' } : {} }),
    }) as unknown as Parameters<typeof readServiceAccount>[0]['apiClient'];

  it('readServiceAccount returns the account while it exists and undefined once the route answers 404', async () => {
    const args = { apiClient: accountApiClient(200), headers: {}, serviceAccountId: 'sa-1' };
    expect(await readServiceAccount(args)).toEqual({ id: 'sa-1' });
    expect(await readServiceAccount({ ...args, apiClient: accountApiClient(404) })).toBeUndefined();
    await expect(readServiceAccount({ ...args, apiClient: accountApiClient(500) })).rejects.toThrow(
      'Read service account sa-1: status 500'
    );
  });
});

describe('API version headers', () => {
  it('startWorker sends the internal version to the worker route and the public one to the executions route', async () => {
    const requests: Recorded[] = [];
    const workerId = 'system-security-floor-alert-triage';
    const apiClient = recordingApiClient(requests, workerId);
    // What the journey specs pass: the suite's internal v1 headers, for the AlertZero routes.
    const headers = { ...INTERNAL_V1_HEADERS, cookie: 'sid=abc' };

    const started = await startWorker({
      apiClient,
      headers,
      spaceId: 'probe-space',
      workerId,
      serviceAccountId: 'sa-1',
      timeoutMs: 1_000,
    });
    expect(started.executionId).toBe('exec-1');
    expect(started.serviceAccountId).toBe('sa-1');

    const executions = requests.filter((r) => r.url.includes('/api/workflows/workflow/'));
    expect(executions).toHaveLength(1);
    expect(executions[0].headers['elastic-api-version']).toBe('2023-10-31');
    expect(executions[0].headers.cookie).toBe('sid=abc'); // the caller's authentication is kept
    // The worker routes keep the internal version.
    for (const request of requests.filter((r) => r.url.includes('/internal/alertzero/'))) {
      expect(request.headers['elastic-api-version']).toBe('1');
    }
  });
});
