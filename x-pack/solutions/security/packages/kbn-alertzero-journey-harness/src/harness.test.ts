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
import { descendsFromRoot, descendantsOfRoot, readChain, runsOf } from './chain';
import { buildRunRecord, writeRunRecord } from './run_record';
import { assertJourney } from './verdict';
import { ExecutionStatus } from '@kbn/workflows';
import { INTERNAL_V1_HEADERS } from './api';
import { readServiceAccount, startWorker, WORKER_SCHEDULE } from './worker';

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

  /** Answers each execution and children read from the tables, and a 503 for `failChildrenOf`. */
  const chainApiClient = (failChildrenOf?: string) =>
    ({
      get: async (url: string) => {
        const children = url.match(/executions\/([^/?]+)\/children/);
        if (children) {
          return children[1] === failChildrenOf
            ? { statusCode: 503, body: {} }
            : {
                statusCode: 200,
                body: children[1] === 'root' ? [{ executionId: 'child' }] : [],
              };
        }
        const executionId = url.match(/executions\/([^/?]+)/)?.[1];
        return {
          statusCode: 200,
          body: { workflowId: `wf-${executionId}`, status: ExecutionStatus.COMPLETED },
        };
      },
    }) as unknown as Parameters<typeof readChain>[0]['apiClient'];

  it('reads the root and every run below it', async () => {
    const read = await readChain({
      apiClient: chainApiClient(),
      headers: {},
      spaceId: 'space',
      rootExecutionId: 'root',
    });
    expect(read?.nodes.map(({ executionId }) => executionId)).toEqual(['root', 'child']);
  });

  it('returns no trace when a read is transient, so a missing run never looks settled', async () => {
    const read = await readChain({
      apiClient: chainApiClient('root'),
      headers: {},
      spaceId: 'space',
      rootExecutionId: 'root',
    });
    expect(read).toBeUndefined();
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
