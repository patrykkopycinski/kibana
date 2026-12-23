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
import { INTERNAL_V1_HEADERS } from './api';
import {
  readServiceAccount,
  startWorker,
  waitForChainToSettle,
  withWorker,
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
    expect(record.totals).toEqual({ tokens: 150, cost_usd: 150, segments: 2 });
    expect(record.segments[0].workflow_execution_id).toBe('a-exec');
    expect(record.quality.verdict).toBe(verdict);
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
}

type ChainApiClient = Parameters<typeof readChain>[0]['apiClient'];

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
  { failChildrenOf, failStepsOf, failStep }: ChainApiFailures = {}
): ChainApiClient => {
  const asyncSteps: FakeAsyncStep[] = Object.entries(executions).flatMap(([parent, execution]) =>
    (execution.asyncChildren ?? []).map((childId, index) => ({
      id: `${parent}-async-${index}`,
      parent,
      childId,
    }))
  );
  return {
    get: async (url: string) => {
      const publicUrl = url.replace(/^\/s\/[^/]+\//, '');
      const base = 'api/workflows/executions/';
      if (!publicUrl.startsWith(base)) {
        return { statusCode: 404, body: {} };
      }
      const rest = publicUrl.slice(base.length).split('?')[0];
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
        return {
          statusCode: 200,
          body: {
            page: 1,
            size: 1000,
            total: asyncSteps.filter(({ parent }) => parent === executionId).length,
            results: asyncSteps
              .filter(({ parent }) => parent === executionId)
              .map(({ id }) => ({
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
      if (!execution) {
        return { statusCode: 404, body: {} };
      }
      return {
        statusCode: 200,
        body: { workflowId: execution.workflowId, status: execution.status },
      };
    },
  } as unknown as ChainApiClient;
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
    firstExecutionId = 'exec-1'
  ) => {
    const chain = chainApiClient(executions);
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
