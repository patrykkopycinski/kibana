/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { SpaceArgs } from './api';
import { poll } from './api';
import { findRunStartedAfter, followChain } from './chain';
import { decide, proposalsOfInvestigation } from './decide';
import { proposalsFor } from './incident';
import { startWorker, withWorker } from './worker';

type ApiClient = SpaceArgs['apiClient'];
type EsClient = Parameters<typeof proposalsFor>[0]['esClient'];

interface Response {
  statusCode: number;
  body: unknown;
}

const WORKER_ID = 'system-security-floor-alert-triage';
const SPACE = { headers: {}, spaceId: 'space-a' };

/**
 * An apiClient that answers the worker, executions, chain and service-account routes, records each
 * request as `<METHOD> <route>`, and returns `executions()` for the executions list. The first
 * run is terminal and started nothing, so the chain reads see one completed execution with no
 * step of either `workflow.execute` kind.
 */
const workerApiClient = (
  calls: string[],
  { executions }: { executions: () => Array<{ id: string; startedAt: string }> }
): ApiClient => {
  const route = (url: string): string => {
    if (url.includes('/api/workflows/workflow/')) return 'executions';
    if (/\/api\/workflows\/executions\/[^/]+\/children/.test(url)) return 'children';
    if (/\/api\/workflows\/executions\/[^/]+\/steps/.test(url)) return 'steps';
    if (url.includes('/api/workflows/executions/')) return 'execution';
    if (url.includes('/internal/alertzero/workers/')) return 'worker';
    if (url.includes('/internal/alertzero/workers')) return 'workers';
    if (url.includes('service_account')) return 'service-account';
    return url;
  };
  const answer =
    (method: string) =>
    async (url: string): Promise<Response> => {
      calls.push(`${method} ${route(url)}`);
      switch (`${method} ${route(url)}`) {
        case 'GET workers':
          return {
            statusCode: 200,
            body: { workers: [{ id: WORKER_ID, enabled: false, settingsRevision: 1 }] },
          };
        case 'GET executions':
          return { statusCode: 200, body: { results: executions(), total: 0, page: 1 } };
        case 'GET execution':
          return {
            statusCode: 200,
            body: { id: 'exec-1', workflowId: `${WORKER_ID}-space-a`, status: 'completed' },
          };
        case 'GET children':
          return { statusCode: 200, body: [] };
        case 'GET steps':
          return { statusCode: 200, body: { results: [], total: 0, page: 1, size: 1000 } };
        case 'POST service-account':
          return { statusCode: 200, body: { id: 'sa-1' } };
        default:
          return { statusCode: 200, body: {} };
      }
    };
  return {
    get: answer('GET'),
    post: answer('POST'),
    patch: answer('PATCH'),
    delete: answer('DELETE'),
  } as unknown as ApiClient;
};

const startedNow = () => [{ id: 'exec-1', startedAt: new Date(Date.now() + 1_000).toISOString() }];

describe('startWorker', () => {
  it('returns the first execution that started after the PATCH, not an earlier run', async () => {
    const calls: string[] = [];
    const apiClient = workerApiClient(calls, {
      executions: () => [
        { id: 'left-behind', startedAt: new Date(Date.now() - 60_000).toISOString() },
        { id: 'second', startedAt: new Date(Date.now() + 5_000).toISOString() },
        { id: 'first', startedAt: new Date(Date.now() + 1_000).toISOString() },
      ],
    });

    const started = await startWorker({
      apiClient,
      ...SPACE,
      workerId: WORKER_ID,
      serviceAccountId: 'sa-1',
      timeoutMs: 1_000,
    });

    expect(started.executionId).toBe('first');
    expect(started.workflowId).toBe(`${WORKER_ID}-space-a`);
  });
});

describe('withWorker teardown', () => {
  it('disables the worker, then deletes the account it created', async () => {
    const calls: string[] = [];
    const apiClient = workerApiClient(calls, { executions: startedNow });

    const result = await withWorker({ apiClient, ...SPACE, workerId: WORKER_ID }, async () => 'ok');

    expect(result).toBe('ok');
    expect(calls).toEqual([
      'POST service-account',
      'GET workers',
      'PATCH worker',
      'GET executions',
      // The teardown first waits for the chain below the first run.
      'GET execution',
      'GET execution',
      'GET children',
      'GET steps',
      'PATCH worker',
      'DELETE service-account',
    ]);
  });

  it('still disables the worker and deletes the account when run throws', async () => {
    const calls: string[] = [];
    const apiClient = workerApiClient(calls, { executions: startedNow });

    await expect(
      withWorker({ apiClient, ...SPACE, workerId: WORKER_ID }, async () => {
        throw new Error('run failed');
      })
    ).rejects.toThrow('run failed');

    expect(calls.slice(-2)).toEqual(['PATCH worker', 'DELETE service-account']);
  });

  it('still disables the worker and deletes the account when the first run never starts', async () => {
    const calls: string[] = [];
    const apiClient = workerApiClient(calls, { executions: () => [] });

    await expect(
      withWorker({ apiClient, ...SPACE, workerId: WORKER_ID, timeoutMs: 0 }, async () => 'ok')
    ).rejects.toThrow(/Timed out after 0ms waiting for the first execution/);

    expect(calls.slice(-2)).toEqual(['PATCH worker', 'DELETE service-account']);
  });

  it('runs the prerequisites cleanup after disabling, and keeps their account', async () => {
    const calls: string[] = [];
    const apiClient = workerApiClient(calls, { executions: startedNow });
    const prerequisites = async () => ({
      serviceAccountId: 'sa-hunt',
      cleanup: async () => {
        calls.push('cleanup');
      },
    });

    await withWorker(
      { apiClient, ...SPACE, workerId: WORKER_ID, prerequisites },
      async () => undefined
    );

    expect(calls).not.toContain('POST service-account');
    expect(calls).not.toContain('DELETE service-account');
    expect(calls.slice(-2)).toEqual(['PATCH worker', 'cleanup']);
  });

  it('does not disable a worker it never enabled when the account cannot be created', async () => {
    const calls: string[] = [];
    const apiClient = {
      ...workerApiClient(calls, { executions: startedNow }),
      post: async () => {
        calls.push('POST service-account');
        return { statusCode: 403, body: { message: 'forbidden' } };
      },
    } as unknown as ApiClient;

    await expect(
      withWorker({ apiClient, ...SPACE, workerId: WORKER_ID }, async () => 'ok')
    ).rejects.toThrow(/Create the worker service account: status 403/);

    expect(calls).toEqual(['POST service-account']);
  });
});

describe('poll', () => {
  it('times out with what it waited for', async () => {
    await expect(
      poll('the thing', async () => undefined, { timeoutMs: 0, intervalMs: 1 })
    ).rejects.toThrow('Timed out after 0ms waiting for the thing');
  });

  it('fails early when onPoll throws, without reading', async () => {
    const read = jest.fn(async () => 'value');
    await expect(
      poll('the thing', read, {
        timeoutMs: 60_000,
        onPoll: () => {
          throw new Error('the run failed');
        },
      })
    ).rejects.toThrow('the run failed');
    expect(read).not.toHaveBeenCalled();
  });
});

describe('followChain', () => {
  /** An apiClient answering one completed root run without children. */
  const chainClient = (onRead: (url: string) => void): ApiClient =>
    ({
      get: async (url: string): Promise<Response> => {
        onRead(url);
        if (url.includes('/children')) {
          return { statusCode: 200, body: [] };
        }
        return { statusCode: 200, body: { id: 'root-1', status: 'completed' } };
      },
    }) as unknown as ApiClient;

  it('runs onPoll before each read, and fails the wait when it throws', async () => {
    const order: string[] = [];
    await followChain({
      ...SPACE,
      apiClient: chainClient((url) => order.push(`read ${url}`)),
      rootExecutionId: 'root-1',
      timeoutMs: 1_000,
      intervalMs: 1,
      onPoll: () => {
        order.push('onPoll');
      },
    });
    expect(order[0]).toBe('onPoll');
    expect(order.length).toBeGreaterThan(1);

    const reads: string[] = [];
    await expect(
      followChain({
        ...SPACE,
        apiClient: chainClient((url) => reads.push(url)),
        rootExecutionId: 'root-1',
        timeoutMs: 1_000,
        intervalMs: 1,
        onPoll: () => {
          throw new Error('the model was not answered');
        },
      })
    ).rejects.toThrow('the model was not answered');
    expect(reads).toHaveLength(0);
  });
  it('lists the runs of the workflow and keeps the earliest one started at or after `since`', async () => {
    const lists: string[] = [];
    const apiClient = {
      get: async (url: string): Promise<Response> => {
        lists.push(url);
        return {
          statusCode: 200,
          body: {
            results: [
              { id: 'old', startedAt: '2026-01-01T00:00:00.000Z', status: 'completed' },
              { id: 'late', startedAt: '2026-01-01T00:00:05.000Z', status: 'completed' },
              { id: 'first', startedAt: '2026-01-01T00:00:02.000Z', status: 'running' },
            ],
          },
        };
      },
    } as unknown as ApiClient;
    const run = await findRunStartedAfter({
      ...SPACE,
      apiClient,
      workflowId: 'sweep',
      since: Date.parse('2026-01-01T00:00:01.000Z'),
    });
    expect(run).toMatchObject({ executionId: 'first', workflowId: 'sweep' });
    expect(lists[0]).toContain('/api/workflows/workflow/sweep/executions');
  });

  it('returns undefined while the workflow lists no run started at or after `since`', async () => {
    const apiClient = {
      get: async (): Promise<Response> => ({
        statusCode: 200,
        body: { results: [{ id: 'old', startedAt: '2026-01-01T00:00:00.000Z' }] },
      }),
    } as unknown as ApiClient;
    const run = await findRunStartedAfter({
      ...SPACE,
      apiClient,
      workflowId: 'sweep',
      since: Date.parse('2026-01-01T00:00:01.000Z'),
    });
    expect(run).toBeUndefined();
  });
});

describe('proposalsOfInvestigation', () => {
  const listingClient = (statuses: number[], got: string[]) =>
    ({
      get: async (url: string) => {
        got.push(url);
        const statusCode = statuses.shift() ?? 200;
        return { statusCode, body: statusCode === 200 ? { proposals: [{ id: 'p-1' }] } : {} };
      },
    }) as unknown as ApiClient;

  it('filters by the conversation, and lists the whole space without one', async () => {
    const got: string[] = [];
    const client = listingClient([200, 200], got);
    await expect(
      proposalsOfInvestigation({ ...SPACE, apiClient: client, conversationId: 'c 1' })
    ).resolves.toHaveLength(1);
    await expect(proposalsOfInvestigation({ ...SPACE, apiClient: client })).resolves.toHaveLength(
      1
    );
    expect(got).toEqual([
      '/s/space-a/internal/proposals?conversationId=c%201',
      '/s/space-a/internal/proposals',
    ]);
  });

  it('reads as undefined on a transient status, so a wait polls on', async () => {
    await expect(
      proposalsOfInvestigation({
        ...SPACE,
        apiClient: listingClient([503], []),
        conversationId: 'c-1',
      })
    ).resolves.toBeUndefined();
  });

  it('fails on a status that is neither transient nor 200', async () => {
    await expect(
      proposalsOfInvestigation({
        ...SPACE,
        apiClient: listingClient([403], []),
        conversationId: 'c-1',
      })
    ).rejects.toThrow(/List the proposals: status 403/);
  });
});

describe('decide', () => {
  // The clock moves with the timers, so the poll's deadline passes when they are advanced.
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const decideClient = (statuses: number[], posted: unknown[]) =>
    ({
      post: async (url: string, { body }: { body: unknown }) => {
        posted.push({ url, body });
        const statusCode = statuses.shift() ?? 200;
        return { statusCode, body: {} };
      },
    }) as unknown as ApiClient;

  it('retries while the route answers 409, then succeeds', async () => {
    const posted: unknown[] = [];
    const pending = decide({
      apiClient: decideClient([409, 200], posted),
      ...SPACE,
      proposalId: 'p-1',
      action: 'dismiss',
    });
    await jest.advanceTimersByTimeAsync(2_000);
    await pending;

    expect(posted).toHaveLength(2);
    expect(posted[0]).toEqual({
      url: '/s/space-a/internal/proposals/p-1/dismiss',
      body: { dismissReason: 'no_reason' },
    });
  });

  it('fails at once on a status other than 409', async () => {
    const posted: unknown[] = [];
    await expect(
      decide({
        apiClient: decideClient([500], posted),
        ...SPACE,
        proposalId: 'p-1',
        action: 'approve',
      })
    ).rejects.toThrow(/approve proposal p-1: status 500/);
    expect(posted).toHaveLength(1);
  });

  it('gives up after timeoutMs while the route keeps answering 409', async () => {
    const posted: unknown[] = [];
    const pending = decide({
      apiClient: decideClient([409, 409, 409], posted),
      ...SPACE,
      proposalId: 'p-1',
      action: 'approve',
      timeoutMs: 0,
    });
    const settled = expect(pending).rejects.toThrow(/Timed out after 0ms/);
    await jest.advanceTimersByTimeAsync(2_000);
    await settled;
  });
});

describe('proposalsFor', () => {
  it('joins the proposal tags of the incident alerts into one entry per proposal', async () => {
    const search = jest.fn(async () => ({
      hits: {
        hits: [
          {
            _id: 'a1',
            _source: { 'kibana.alert.workflow_tags': ['az:incident:i-1', 'az:proposal:p-1'] },
          },
          {
            _id: 'a2',
            _source: { 'kibana.alert.workflow_tags': ['az:proposal:p-1', 'az:proposal:p-2'] },
          },
          { _id: 'a3', _source: { 'kibana.alert.workflow_tags': 'not-a-list' } },
          { _id: 'a4', _source: {} },
        ],
      },
    }));

    const proposals = await proposalsFor({
      esClient: { search } as unknown as EsClient,
      spaceId: 'space-a',
      incidentId: 'i-1',
    });

    expect(proposals).toEqual([
      { proposalId: 'p-1', alertIds: ['a1', 'a2'] },
      { proposalId: 'p-2', alertIds: ['a2'] },
    ]);
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({
        index: '.alerts-security.alerts-space-a',
        query: { term: { 'kibana.alert.workflow_tags': 'az:incident:i-1' } },
      })
    );
  });
});
