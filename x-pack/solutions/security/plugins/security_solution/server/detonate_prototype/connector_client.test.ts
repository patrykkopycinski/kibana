/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import Boom from '@hapi/boom';
import type { ActionsClient } from '@kbn/actions-plugin/server';
import { loggerMock } from '@kbn/logging-mocks';

import type { DetonateTask } from '../../common/detonate_prototype';
import {
  DETONATE_LOG_MAX_CHARS,
  DETONATE_LOG_NOT_WRITTEN_DETAILS,
} from '../../common/detonate_prototype';
import { DetonateServiceError } from './client';
import { CONNECTOR_MAX_SAMPLE_BYTES, createConnectorDetonateClient } from './connector_client';

const TOKEN = 'enrollment-token-must-not-leak';
const CONNECTOR_ID = 'detonate-connector';
const SERVICE_BODY = 'internal detail from the service body';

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

const ok = (data: unknown) => ({ status: 'ok' as const, actionId: CONNECTOR_ID, data });
const failed = (message: string, serviceMessage?: string) => ({
  status: 'error' as const,
  actionId: CONNECTOR_ID,
  message,
  ...(serviceMessage ? { serviceMessage } : {}),
});

describe('createConnectorDetonateClient', () => {
  let execute: jest.Mock;
  let logger: ReturnType<typeof loggerMock.create>;

  const client = () =>
    createConnectorDetonateClient({
      getActionsClient: async () => ({ execute } as unknown as ActionsClient),
      connectorId: CONNECTOR_ID,
      requestTimeoutMs: 1_000,
      logger,
    });

  /** The params of the nth `execute` call. */
  const sent = (call = 0) => execute.mock.calls[call][0];

  const expectServiceError = async (promise: Promise<unknown>, statusCode: number) => {
    const error = await promise.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DetonateServiceError);
    expect((error as DetonateServiceError).statusCode).toBe(statusCode);
    return error as DetonateServiceError;
  };

  beforeEach(() => {
    execute = jest.fn();
    logger = loggerMock.create();
  });

  describe('actions', () => {
    it('runs the configured connector with a raised response ceiling and a timeout', async () => {
      execute.mockResolvedValue(ok({ status: 'ok' }));

      expect(await client().healthcheck()).toEqual({ status: 'ok' });

      expect(sent()).toEqual({
        actionId: CONNECTOR_ID,
        params: {
          subAction: 'healthcheck',
          subActionParams: {},
          fetchOptions: { max_content_length: 20 * 1024 * 1024 },
        },
        signal: expect.any(AbortSignal),
      });
    });

    it('submits a hash with only the options the connector declares', async () => {
      execute.mockResolvedValue(ok(rawTask()));

      await client().submitHash({
        sample_hash: 'b'.repeat(64),
        tags: ['space:default'],
        exec_wait_secs: 120,
        vm_os_family: 'linux',
        vm_has_internet: undefined,
      });

      expect(sent().params.subAction).toBe('submitHash');
      expect(sent().params.subActionParams).toEqual({
        tags: ['space:default'],
        exec_wait_secs: 120,
        vm_os_family: 'linux',
        sample_hash: 'b'.repeat(64),
      });
    });

    it('submits a file as base64 with its filename', async () => {
      execute.mockResolvedValue(ok(rawTask()));

      await client().submitFile(
        { sample_filename: 'sample.exe', ancillary_files: [] },
        { filename: 'sample.exe', body: Buffer.from('MZ') }
      );

      expect(sent().params.subAction).toBe('submitFile');
      expect(sent().params.subActionParams).toEqual({
        sample_filename: 'sample.exe',
        file: Buffer.from('MZ').toString('base64'),
        filename: 'sample.exe',
      });
    });

    it('reads a task by id', async () => {
      execute.mockResolvedValue(ok(rawTask({ id: 'task-9' })));

      expect((await client().getTask('task-9')).id).toBe('task-9');
      expect(sent().params).toMatchObject({
        subAction: 'getTask',
        subActionParams: { taskId: 'task-9' },
      });
    });

    it('unwraps task updates', async () => {
      execute.mockResolvedValue(
        ok({ updates: [{ task: rawTask(), timestamp: '2026-11-01T10:01:00.000Z' }] })
      );

      const updates = await client().getTaskUpdates('task-1');

      expect(updates).toHaveLength(1);
      expect(updates[0].timestamp).toBe('2026-11-01T10:01:00.000Z');
    });

    it.each([
      ['production-endpoint-alerts', 'production_endpoint'],
      ['diagnostic-endpoint-alerts', 'diagnostic_endpoint'],
      ['production-detection-alerts', 'production_detection'],
    ] as const)('maps %s to the connector source %s', async (kind, source) => {
      execute.mockResolvedValue(ok({ alerts: [{ _id: 'alert-1' }] }));

      expect(await client().getTaskAlerts('task-1', kind, 50)).toEqual([{ _id: 'alert-1' }]);
      expect(sent().params).toMatchObject({
        subAction: 'getTaskAlerts',
        subActionParams: { taskId: 'task-1', source, limit: 50 },
      });
    });

    it('leaves out an alert limit that was not given', async () => {
      execute.mockResolvedValue(ok({ alerts: [] }));

      await client().getTaskAlerts('task-1', 'production-endpoint-alerts');

      expect(sent().params.subActionParams).toEqual({
        taskId: 'task-1',
        source: 'production_endpoint',
      });
    });

    it('drops an empty query string from a task search', async () => {
      execute.mockResolvedValue(ok({ tasks: [rawTask()], offset: 0, size: 10 }));

      const page = await client().listTasks({ query_string: '', size: 10, order: 'desc' });

      expect(page.tasks).toHaveLength(1);
      expect(sent().params.subActionParams).toEqual({ size: 10, order: 'desc' });
    });

    it('looks a sample up by its lowercased sha256', async () => {
      execute.mockResolvedValue(ok({ tasks: [rawTask()] }));

      await client().findTasksByHash('C'.repeat(64), 5);

      expect(sent().params).toMatchObject({
        subAction: 'findTasksByHash',
        subActionParams: { sha256: 'c'.repeat(64), size: 5 },
      });
    });
  });

  describe('enrollment token redaction', () => {
    it('redacts every task-shaped answer', async () => {
      execute.mockResolvedValue(ok(rawTask()));
      expect(await client().getTask('task-1')).not.toHaveProperty('agent_fleet_enrollment_token');

      execute.mockResolvedValue(ok({ tasks: [rawTask()] }));
      const [found] = await client().findTasksByHash('a'.repeat(64));
      expect(found).not.toHaveProperty('agent_fleet_enrollment_token');
      const { tasks } = await client().listTasks();
      expect(tasks[0]).not.toHaveProperty('agent_fleet_enrollment_token');

      execute.mockResolvedValue(ok({ updates: [{ task: rawTask(), timestamp: 't' }] }));
      const [update] = await client().getTaskUpdates('task-1');
      expect(update.task).not.toHaveProperty('agent_fleet_enrollment_token');
    });
  });

  describe('options the connector cannot carry', () => {
    it.each([
      ['vm_architecture', { vm_architecture: 'arm64' as const }],
      ['agent_dist_base_url', { agent_dist_base_url: 'https://example.invalid' }],
    ])('refuses %s instead of dropping it', async (key, options) => {
      const error = await expectServiceError(
        client().submitHash({ sample_hash: 'a'.repeat(64), ...options }),
        400
      );
      expect(error.message).toContain(key);
      expect(execute).not.toHaveBeenCalled();
    });

    it('refuses ancillary_files on a file submission', async () => {
      await expectServiceError(
        client().submitFile(
          { ancillary_files: [{ source_url: 'https://example.invalid/a', filename: 'a' }] },
          { filename: 's', body: Buffer.from('MZ') }
        ),
        400
      );
      expect(execute).not.toHaveBeenCalled();
    });

    it.each([901, -1, 1.5])('refuses exec_wait_secs %s', async (execWaitSecs) => {
      await expectServiceError(
        client().submitHash({ sample_hash: 'a'.repeat(64), exec_wait_secs: execWaitSecs }),
        400
      );
      expect(execute).not.toHaveBeenCalled();
    });

    it('refuses a sample over the connector limit before calling it', async () => {
      await expectServiceError(
        client().submitFile(
          {},
          { filename: 'big.bin', body: Buffer.alloc(CONNECTOR_MAX_SAMPLE_BYTES + 1) }
        ),
        400
      );
      expect(execute).not.toHaveBeenCalled();
    });
  });

  describe('errors', () => {
    it('keeps a privilege failure as a 403', async () => {
      execute.mockRejectedValue(Boom.forbidden(`Unauthorized to execute ${SERVICE_BODY}`));

      const error = await expectServiceError(client().getTask('task-1'), 403);

      expect(error.message).not.toContain(SERVICE_BODY);
    });

    it('turns any other throw into a 502, including a missing connector', async () => {
      execute.mockRejectedValue(Boom.notFound(`Saved object not found ${SERVICE_BODY}`));

      const error = await expectServiceError(client().getTask('task-1'), 502);

      expect(error.message).not.toContain(SERVICE_BODY);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(SERVICE_BODY));
    });

    it('turns a params validation failure into a 400', async () => {
      execute.mockResolvedValue(failed(`error validating action params: ${SERVICE_BODY}`));

      const error = await expectServiceError(client().getTask('task-1'), 400);

      expect(error.message).not.toContain(SERVICE_BODY);
    });

    it.each([
      [404, 404],
      [429, 429],
      [500, 502],
      [401, 502],
    ])('maps a service %s to %s', async (serviceStatus, expected) => {
      execute.mockResolvedValue(
        failed(`Detonate getTask failed (status ${serviceStatus}): ${SERVICE_BODY}`)
      );

      const error = await expectServiceError(client().getTask('task-1'), expected);

      expect(error.message).toBe(`The detonation service answered ${serviceStatus}.`);
      expect(error.code).toBeUndefined();
    });

    it('keeps the error code the connector appended to its message', async () => {
      execute.mockResolvedValue(
        failed(
          `Detonate submitHash failed (status 502): ${SERVICE_BODY} [error submit_outcome_unknown]`
        )
      );

      const error = await expectServiceError(
        client().submitHash({ sample_hash: 'a'.repeat(64) }),
        502
      );

      expect(error.code).toBe('submit_outcome_unknown');
      // The service's own detail stays in the log only.
      expect(error.message).toBe('The detonation service answered 502.');
      expect(error.message).not.toContain(SERVICE_BODY);
    });

    it('maps a service 409 and 422 through instead of flattening them to an outage', async () => {
      execute.mockResolvedValue(
        failed(`Detonate submitHash failed (status 409): ${SERVICE_BODY} [error duplicate_hash]`)
      );

      const duplicate = await expectServiceError(
        client().submitHash({ sample_hash: 'a'.repeat(64) }),
        409
      );
      expect(duplicate.code).toBe('duplicate_hash');

      execute.mockResolvedValue(
        failed(`Detonate submitHash failed (status 422): ${SERVICE_BODY} [error invalid_hash]`)
      );

      const rejected = await expectServiceError(
        client().submitHash({ sample_hash: 'a'.repeat(64) }),
        422
      );
      expect(rejected.code).toBe('invalid_hash');
    });

    it.each([
      [
        'a misconfigured connector',
        'the Detonate connector is missing the required URL configuration field',
      ],
      ['an actions rate limit', 'Action execution rate limit exceeded for connector: .detonate'],
      ['an unrecognised connector error', 'an error occurred while running the action'],
      [
        'an unrelated error that mentions timing out',
        'the report timed out of its retention window',
      ],
      ['an unrelated "timed out" phrase', 'the session timed out waiting for a human'],
    ])('keeps %s a 502 and logs the detail', async (_name, message) => {
      execute.mockResolvedValue(failed(message, SERVICE_BODY));

      const error = await expectServiceError(client().getTask('task-1'), 502);

      expect(error.message).not.toContain('unavailable');
      expect(error.message).not.toContain(SERVICE_BODY);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(SERVICE_BODY));
    });

    it.each([
      ['a refused connection', 'connect ECONNREFUSED 10.0.0.4:8080'],
      ['an unresolvable host', 'getaddrinfo ENOTFOUND detonate.internal'],
      ['a request timeout', 'timeout of 30000ms exceeded'],
      ['a socket timeout', 'connect ETIMEDOUT 10.0.0.4:8080'],
    ])('turns %s into an unavailable sandbox (503) and logs the detail', async (_name, detail) => {
      execute.mockResolvedValue(
        failed('an error occurred while running the action', `${detail} ${SERVICE_BODY}`)
      );

      const error = await expectServiceError(client().getTask('task-1'), 503);

      expect(error.message).toContain('sandbox is unavailable');
      expect(error.message).not.toContain(SERVICE_BODY);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(SERVICE_BODY));
    });

    it('lets a numeric service status win over a transport word in its body', async () => {
      execute.mockResolvedValue(failed(`Detonate getTask failed (status 500): ECONNREFUSED`));

      await expectServiceError(client().getTask('task-1'), 502);
    });

    it.each([
      ['a timed-out call', new DOMException('The operation timed out', 'TimeoutError')],
      ['a refused connection', new Error('connect ECONNREFUSED 10.0.0.4:8080')],
      ['a socket timeout', new Error('connect ETIMEDOUT 10.0.0.4:8080')],
    ])('turns %s thrown by the actions client into a 503', async (_name, thrown) => {
      execute.mockRejectedValue(thrown);

      const error = await expectServiceError(client().getTask('task-1'), 503);

      expect(error.message).toContain('sandbox is unavailable');
    });

    it("turns the transport aborting on the call's own deadline into a 503", async () => {
      execute.mockImplementation(
        ({ signal }: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () =>
              reject(new DOMException('This operation was aborted', 'AbortError'))
            );
          })
      );

      const error = await expectServiceError(
        createConnectorDetonateClient({
          getActionsClient: async () => ({ execute } as unknown as ActionsClient),
          connectorId: CONNECTOR_ID,
          requestTimeoutMs: 5,
          logger,
        }).getTask('task-1'),
        503
      );

      expect(error.message).toContain('sandbox is unavailable');
    });

    it.each([
      ['an abort the call did not time out on', new DOMException('Aborted', 'AbortError')],
      ['an unrelated error that mentions timing out', new Error('the session timed out')],
    ])('keeps %s thrown by the actions client a 502', async (_name, thrown) => {
      execute.mockRejectedValue(thrown);

      const error = await expectServiceError(client().getTask('task-1'), 502);

      expect(error.message).not.toContain('unavailable');
    });

    it('rejects an answer of the wrong shape', async () => {
      execute.mockResolvedValue(ok({ unexpected: true }));

      await expectServiceError(client().listTasks(), 502);
      await expectServiceError(client().healthcheck(), 502);
      await expectServiceError(client().getTaskAlerts('task-1', 'production-endpoint-alerts'), 502);
    });
  });

  describe('getTaskLog', () => {
    /** The connector spec's own message shape: the service's detail follows the status. */
    const logFailed = (status: number, detail: string) =>
      failed(`Detonate getTaskLog failed (status ${status}): ${detail}`);

    it('passes the sub-action through with the task id and log type', async () => {
      execute.mockResolvedValue(ok({ log: 'startup line 1\n', truncated: false }));

      await client().getTaskLog('task-1', 'script');

      expect(sent()).toMatchObject({
        actionId: CONNECTOR_ID,
        params: {
          subAction: 'getTaskLog',
          subActionParams: { taskId: 'task-1', logType: 'script' },
        },
      });
    });

    it('returns the log and its truncated flag from the connector spec', async () => {
      execute.mockResolvedValue(ok({ log: 'sample output', truncated: false }));

      await expect(client().getTaskLog('task-1', 'exec')).resolves.toEqual({
        available: true,
        log: 'sample output',
        truncated: false,
      });
    });

    it("keeps the connector's truncated flag", async () => {
      execute.mockResolvedValue(ok({ log: 'x'.repeat(10), truncated: true }));

      const result = await client().getTaskLog('task-1', 'exec');

      expect(result).toEqual({ available: true, log: 'x'.repeat(10), truncated: true });
    });

    it('caps the log at the shared ceiling itself, so it matches the direct client whatever the spec returned', async () => {
      execute.mockResolvedValue(
        ok({ log: 'x'.repeat(DETONATE_LOG_MAX_CHARS + 25), truncated: false })
      );

      const result = await client().getTaskLog('task-1', 'exec');

      expect(result.available && result.log).toHaveLength(DETONATE_LOG_MAX_CHARS);
      expect(result.available && result.truncated).toBe(true);
    });

    it('returns the body verbatim, with no redaction or parsing', async () => {
      const log = '<img src=x onerror=alert(1)>\n{"detail":"looks like json"}';
      execute.mockResolvedValue(ok({ log, truncated: false }));

      const result = await client().getTaskLog('task-1', 'exec');

      expect(result).toEqual({ available: true, log, truncated: false });
    });

    it.each([
      ['script', DETONATE_LOG_NOT_WRITTEN_DETAILS.script],
      ['exec', DETONATE_LOG_NOT_WRITTEN_DETAILS.exec],
    ] as const)(
      'answers `{ available: false }` for the 404 that means the %s log was never written',
      async (logType, detail) => {
        execute.mockResolvedValue(logFailed(404, detail));

        await expect(client().getTaskLog('task-1', logType)).resolves.toEqual({ available: false });
      }
    );

    it('does not read the other log type\'s not-written detail as "no log"', async () => {
      execute.mockResolvedValue(logFailed(404, DETONATE_LOG_NOT_WRITTEN_DETAILS.script));

      const error = await expectServiceError(client().getTaskLog('task-1', 'exec'), 404);

      expect(error.message).toBe('The detonation service answered 404.');
    });

    it('raises a 404 for an unknown task, with the same message the direct client raises', async () => {
      execute.mockResolvedValue(logFailed(404, 'Task not found'));

      const error = await expectServiceError(client().getTaskLog('missing', 'script'), 404);

      expect(error.message).toBe('The detonation service answered 404.');
      expect(error.message).not.toContain('Task not found');
    });

    it('raises a 404 for a not-written detail with a different status, rather than answering "no log"', async () => {
      execute.mockResolvedValue(logFailed(500, DETONATE_LOG_NOT_WRITTEN_DETAILS.exec));

      await expectServiceError(client().getTaskLog('task-1', 'exec'), 502);
    });

    it.each([
      [500, 502],
      [401, 502],
      [429, 429],
    ])(
      'maps a service %s to %s with the same message the direct client raises',
      async (status, expected) => {
        execute.mockResolvedValue(logFailed(status, SERVICE_BODY));

        const error = await expectServiceError(client().getTaskLog('task-1', 'exec'), expected);

        expect(error.message).toBe(`The detonation service answered ${status}.`);
        expect(error.message).not.toContain(SERVICE_BODY);
        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(SERVICE_BODY));
      }
    );

    it('turns an unreachable service into an unavailable sandbox (503)', async () => {
      execute.mockResolvedValue(
        failed('an error occurred while running the action', 'connect ECONNREFUSED 10.0.0.4:8080')
      );

      const error = await expectServiceError(client().getTaskLog('task-1', 'script'), 503);

      expect(error.message).toContain('sandbox is unavailable');
    });

    it('rejects an answer of the wrong shape', async () => {
      execute.mockResolvedValue(ok({ unexpected: true }));

      await expectServiceError(client().getTaskLog('task-1', 'exec'), 502);
    });

    it('does not leak the service detail of a not-written log into the logs as an error', async () => {
      execute.mockResolvedValue(logFailed(404, DETONATE_LOG_NOT_WRITTEN_DETAILS.exec));

      await client().getTaskLog('task-1', 'exec');

      // `execute` logs every failed result before classification; that is the
      // operator's diagnosis line, and the message is never forwarded.
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining(DETONATE_LOG_NOT_WRITTEN_DETAILS.exec)
      );
    });
  });
});
