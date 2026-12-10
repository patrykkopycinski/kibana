/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { loggerMock } from '@kbn/logging-mocks';
import type { Dispatcher } from 'undici';

import type { DetonateTask } from '../../common/detonate_prototype';
import {
  DETONATE_LOG_MAX_CHARS,
  DETONATE_LOG_NOT_WRITTEN_DETAILS,
} from '../../common/detonate_prototype';
import { createDetonateClient, DetonateServiceError } from './client';

const TOKEN = 'enrollment-token-must-not-leak';

const rawTask = (overrides: Partial<DetonateTask> = {}): DetonateTask => ({
  id: 'task-1',
  created_at: '2026-11-01T10:00:00.000Z',
  tags: ['space:default'],
  sample_hash: 'a'.repeat(64),
  agent_version: '9.3.0',
  telemetry_cluster_version: '9.3.0',
  last_worker_name: 'detonate.workers.make_summary',
  last_worker_status: 'success',
  exec_wait_secs: 60,
  pre_exec_commands: [],
  exec_commands: [],
  vm_has_internet: false,
  agent_integrations_extra: [],
  agent_integration_policies_patches: {},
  agent_defend_integration_policy_artifacts_url: 'https://artifacts.security.elastic.co/',
  ancillary_files: [],
  files: [],
  vm_tags: [],
  vm_globs_to_collect: [],
  vm_provision_retries: 0,
  vm_infra_cleanup_attempted: false,
  agent_fleet_enrollment_token: TOKEN,
  production_endpoint_alert_groups: [],
  diagnostic_endpoint_alert_groups: [],
  production_detection_alert_groups: [],
  ...overrides,
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('createDetonateClient', () => {
  let fetchMock: jest.SpyInstance;

  const client = () =>
    createDetonateClient({
      baseUrl: 'http://localhost:8787/',
      requestTimeoutMs: 1_000,
      logger: loggerMock.create(),
    });

  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    fetchMock.mockRestore();
  });

  describe('enrollment token redaction', () => {
    it('strips the token from a submitted task', async () => {
      fetchMock.mockResolvedValue(jsonResponse(rawTask()));

      const task = await client().submitHash({ sample_hash: 'a'.repeat(64) });

      expect(task.id).toBe('task-1');
      expect(task).not.toHaveProperty('agent_fleet_enrollment_token');
    });

    it('strips the token from a read task', async () => {
      fetchMock.mockResolvedValue(jsonResponse(rawTask()));

      expect(await client().getTask('task-1')).not.toHaveProperty('agent_fleet_enrollment_token');
    });

    it('strips the token from every task in the updates timeline', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse([
          { task: rawTask(), timestamp: '2026-11-01T10:00:00.000Z' },
          { task: rawTask(), timestamp: '2026-11-01T10:01:00.000Z' },
        ])
      );

      const updates = await client().getTaskUpdates('task-1');

      expect(JSON.stringify(updates)).not.toContain(TOKEN);
    });

    it('strips the token from every task in a search page', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          tasks: [rawTask(), rawTask({ id: 'task-2' })],
          query_string: '',
          offset: 0,
          size: 10,
          order: 'desc',
        })
      );

      const page = await client().listTasks();

      expect(page.tasks.map(({ id }) => id)).toEqual(['task-1', 'task-2']);
      expect(JSON.stringify(page)).not.toContain(TOKEN);
    });
  });

  describe('credentials', () => {
    // The client carries no caller credential: the gateway's identity model is
    // an open design question, and a key that no setting supplies would only
    // suggest one. A per-request header still reaches the service untouched.
    it('sends no Auth header on a read', async () => {
      fetchMock.mockResolvedValue(jsonResponse(rawTask()));

      await client().getTask('task-1');

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('http://localhost:8787/v1/detonate/tasks/task-1');
      expect(new Headers(init.headers).has('auth')).toBe(false);
      expect([...new Headers(init.headers).keys()]).toEqual([]);
    });

    it('sends only the request headers on a write', async () => {
      fetchMock.mockResolvedValue(jsonResponse(rawTask()));

      await client().submitHash({ sample_hash: 'a'.repeat(64) });

      const headers = new Headers(fetchMock.mock.calls[0][1].headers);
      expect(headers.has('auth')).toBe(false);
      expect([...headers.keys()]).toEqual(['content-type']);
    });
  });

  describe('task search', () => {
    it('searches one sample by quoted, lowercased hash, newest first', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ tasks: [], query_string: '', offset: 0, size: 5, order: 'desc' })
      );

      await client().findTasksByHash('A'.repeat(64), 5);

      const url = new URL(fetchMock.mock.calls[0][0]);
      expect(url.pathname).toBe('/v1/detonate/tasks');
      expect(url.searchParams.get('query_string')).toBe(`sample_hash:"${'a'.repeat(64)}"`);
      expect(url.searchParams.get('size')).toBe('5');
      expect(url.searchParams.get('order')).toBe('desc');
    });
  });

  describe('alert reads', () => {
    it('reads one alert kind for a task, passing the limit through', async () => {
      fetchMock.mockResolvedValue(jsonResponse([{ '@timestamp': '2026-01-01T00:00:00Z' }]));

      const docs = await client().getTaskAlerts('task/1', 'diagnostic-endpoint-alerts', 250);

      const url = new URL(fetchMock.mock.calls[0][0]);
      expect(url.pathname).toBe('/v1/detonate/tasks/task%2F1/diagnostic-endpoint-alerts');
      expect(url.searchParams.get('limit')).toBe('250');
      expect(docs).toHaveLength(1);
    });

    it('leaves the limit to the service when none is given', async () => {
      fetchMock.mockResolvedValue(jsonResponse([]));

      await client().getTaskAlerts('task-1', 'production-detection-alerts');

      expect(new URL(fetchMock.mock.calls[0][0]).search).toBe('');
    });
  });

  describe('getTaskLog', () => {
    const textResponse = (body: string, status = 200) =>
      new Response(body, { status, headers: { 'content-type': 'text/plain' } });

    it('reads the plain-text body of the script log from the service log route', async () => {
      fetchMock.mockResolvedValue(textResponse('startup line 1\nstartup line 2\n'));

      await expect(client().getTaskLog('task-1', 'script')).resolves.toEqual({
        available: true,
        log: 'startup line 1\nstartup line 2\n',
        truncated: false,
      });
      expect(new URL(fetchMock.mock.calls[0][0]).pathname).toBe(
        '/v1/detonate/tasks/task-1/script-log'
      );
    });

    it('reads the exec log from its own route', async () => {
      fetchMock.mockResolvedValue(textResponse('sample output'));

      await expect(client().getTaskLog('task-1', 'exec')).resolves.toEqual({
        available: true,
        log: 'sample output',
        truncated: false,
      });
      expect(new URL(fetchMock.mock.calls[0][0]).pathname).toBe(
        '/v1/detonate/tasks/task-1/exec-log'
      );
    });

    it('encodes the task id into the route path', async () => {
      fetchMock.mockResolvedValue(textResponse(''));

      await client().getTaskLog('a/b c', 'script');

      expect(new URL(fetchMock.mock.calls[0][0]).pathname).toBe(
        '/v1/detonate/tasks/a%2Fb%20c/script-log'
      );
    });

    it('returns the body verbatim, with no redaction or parsing', async () => {
      const log = '<img src=x onerror=alert(1)>\n{"detail":"looks like json"}\n\u0000';
      fetchMock.mockResolvedValue(textResponse(log));

      const result = await client().getTaskLog('task-1', 'exec');

      expect(result).toEqual({ available: true, log, truncated: false });
    });

    it('caps the log at the shared ceiling and flags it as truncated', async () => {
      fetchMock.mockResolvedValue(textResponse('x'.repeat(DETONATE_LOG_MAX_CHARS + 25)));

      const result = await client().getTaskLog('task-1', 'exec');

      expect(result.available).toBe(true);
      expect(result.available && result.log).toHaveLength(DETONATE_LOG_MAX_CHARS);
      expect(result.available && result.truncated).toBe(true);
    });

    it('does not flag a log of exactly the ceiling as truncated', async () => {
      fetchMock.mockResolvedValue(textResponse('y'.repeat(DETONATE_LOG_MAX_CHARS)));

      const result = await client().getTaskLog('task-1', 'exec');

      expect(result.available && result.truncated).toBe(false);
      expect(result.available && result.log).toHaveLength(DETONATE_LOG_MAX_CHARS);
    });

    it('answers `{ available: false }` for the 404 that means the sandbox never wrote the script log', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ detail: DETONATE_LOG_NOT_WRITTEN_DETAILS.script }, 404)
      );

      await expect(client().getTaskLog('task-1', 'script')).resolves.toEqual({ available: false });
    });

    it('answers `{ available: false }` for the 404 that means the sandbox never wrote the exec log', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ detail: DETONATE_LOG_NOT_WRITTEN_DETAILS.exec }, 404)
      );

      await expect(client().getTaskLog('task-1', 'exec')).resolves.toEqual({ available: false });
    });

    it('does not read the other log type\'s not-written detail as "no log"', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ detail: DETONATE_LOG_NOT_WRITTEN_DETAILS.script }, 404)
      );

      await expect(client().getTaskLog('task-1', 'exec')).rejects.toMatchObject({
        name: 'DetonateServiceError',
        statusCode: 404,
      });
    });

    it('raises a 404 for an unknown task instead of answering "no log"', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ detail: 'Task not found' }, 404));

      const error = await client()
        .getTaskLog('missing', 'script')
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(DetonateServiceError);
      expect((error as DetonateServiceError).statusCode).toBe(404);
      expect((error as DetonateServiceError).message).toBe('The detonation service answered 404.');
    });

    it('raises a 404 for a 404 whose body is not the service JSON', async () => {
      fetchMock.mockResolvedValue(new Response('not found', { status: 404 }));

      await expect(client().getTaskLog('task-1', 'script')).rejects.toMatchObject({
        name: 'DetonateServiceError',
        statusCode: 404,
      });
    });

    it('collapses a service 500 to 502', async () => {
      fetchMock.mockResolvedValue(new Response('boom', { status: 500 }));

      await expect(client().getTaskLog('task-1', 'exec')).rejects.toMatchObject({
        name: 'DetonateServiceError',
        statusCode: 502,
      });
    });

    it('keeps a 429 as 429', async () => {
      fetchMock.mockResolvedValue(new Response('slow down', { status: 429 }));

      await expect(client().getTaskLog('task-1', 'exec')).rejects.toMatchObject({
        statusCode: 429,
      });
    });

    it('reports an unreachable service as an unavailable sandbox (503)', async () => {
      fetchMock.mockRejectedValue(new TypeError('fetch failed'));

      await expect(client().getTaskLog('task-1', 'script')).rejects.toMatchObject({
        statusCode: 503,
        message: expect.stringContaining('sandbox is unavailable'),
      });
    });
  });

  describe('errors', () => {
    it('passes a 404 through so callers can tell "not yet indexed" from an outage', async () => {
      fetchMock.mockResolvedValue(new Response('not found', { status: 404 }));

      await expect(client().getTask('missing')).rejects.toMatchObject({
        name: 'DetonateServiceError',
        statusCode: 404,
      });
    });

    it('collapses an unexpected service status to 502', async () => {
      fetchMock.mockResolvedValue(new Response('boom', { status: 503 }));

      await expect(client().getTask('task-1')).rejects.toMatchObject({ statusCode: 502 });
    });

    it('keeps a 409 and a 422 so the caller can tell a duplicate or rejected hash from an outage', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ error: 'duplicate_hash', message: 'submitted recently' }, 409)
      );

      const duplicate = await client()
        .submitHash({ sample_hash: 'a'.repeat(64) })
        .catch((caught: unknown) => caught);

      expect(duplicate).toBeInstanceOf(DetonateServiceError);
      expect((duplicate as DetonateServiceError).statusCode).toBe(409);
      expect((duplicate as DetonateServiceError).code).toBe('duplicate_hash');
      // The service body never reaches the analyst-facing message.
      expect((duplicate as DetonateServiceError).message).toBe(
        'The detonation service answered 409.'
      );

      fetchMock.mockResolvedValue(
        jsonResponse({ detail: [{ loc: ['body', 'sample_hash'], msg: 'bad hash' }] }, 422)
      );

      await expect(client().submitHash({ sample_hash: 'a'.repeat(64) })).rejects.toMatchObject({
        statusCode: 422,
        code: undefined,
      });
    });

    it('keeps the error code of an answer whose status says "maybe created"', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(
          { error: 'submit_outcome_unknown', message: 'The task may have been created' },
          502
        )
      );

      await expect(client().submitHash({ sample_hash: 'a'.repeat(64) })).rejects.toMatchObject({
        statusCode: 502,
        code: 'submit_outcome_unknown',
      });
    });

    it('reports an unreachable service as an unavailable sandbox (503) without leaking the URL', async () => {
      fetchMock.mockRejectedValue(new TypeError('fetch failed'));

      const error = await client()
        .getTask('task-1')
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(DetonateServiceError);
      expect((error as DetonateServiceError).statusCode).toBe(503);
      expect((error as DetonateServiceError).message).toContain('sandbox is unavailable');
      expect((error as DetonateServiceError).message).not.toContain('localhost');
    });

    it('reports a timed-out call as an unavailable sandbox too', async () => {
      const timeout = new Error('timed out');
      timeout.name = 'TimeoutError';
      fetchMock.mockRejectedValue(timeout);

      await expect(client().getTask('task-1')).rejects.toMatchObject({
        statusCode: 503,
        message: expect.stringContaining('did not respond'),
      });
    });
  });

  describe('dispatcher', () => {
    it('passes a configured dispatcher to every call', async () => {
      fetchMock.mockResolvedValue(jsonResponse(rawTask()));
      const dispatcher = { dispatch: jest.fn() } as unknown as Dispatcher;

      await createDetonateClient({
        baseUrl: 'https://detonate.example',
        requestTimeoutMs: 1_000,
        logger: loggerMock.create(),
        dispatcher,
      }).submitHash({ sample_hash: 'a'.repeat(64) });

      expect(fetchMock).toHaveBeenCalledWith(
        'https://detonate.example/v1/detonate/submit-hash',
        expect.objectContaining({ dispatcher })
      );
    });

    it('leaves the dispatcher out when none is configured', async () => {
      fetchMock.mockResolvedValue(jsonResponse(rawTask()));

      await client().submitHash({ sample_hash: 'a'.repeat(64) });

      const [, init] = fetchMock.mock.calls[0];
      expect(init.signal).toBeDefined();
      expect(init.dispatcher).toBeUndefined();
    });
  });
});
