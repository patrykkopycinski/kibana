/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/**
 * Detonate prototype — HTTP client for the detonation service.
 *
 * STUB BOUNDARY: in this prototype the base URL points at a local simulator
 * that reproduces the real `/v1/detonate` contract byte-for-byte and either
 * replays recorded real detonations or drives a real VM. Pointing it at the
 * production service is a configuration change, not a code change — which is
 * the property this prototype is meant to demonstrate.
 *
 * The base URL always comes from configuration. No internal hostname appears
 * in this source, and the default is a localhost address that is useless to
 * anyone else.
 */

import type { Logger } from '@kbn/core/server';
import { timeoutSignal } from '@kbn/std';
import type { Dispatcher } from 'undici';

import type {
  DetonateAlertDoc,
  DetonateAlertKind,
  DetonateBaseRequest,
  DetonateHashRequest,
  DetonateLogType,
  DetonateTask,
  DetonateTaskLog,
  DetonateTaskSearchResponse,
  DetonateTaskUpdate,
} from '../../common/detonate_prototype';
import {
  DETONATE_LOG_MAX_CHARS,
  DETONATE_LOG_NOT_WRITTEN_DETAILS,
  quoteQueryValue,
  redactDetonateTask,
} from '../../common/detonate_prototype';

/** Service paths, relative to the configured base URL. */
const API_PREFIX = '/v1/detonate';

export interface DetonateClientOptions {
  /** Base URL of the detonation service, from configuration. */
  baseUrl: string;
  /** Per-request ceiling. A detonation is polled, so no single call is slow. */
  requestTimeoutMs: number;
  logger: Logger;
  /**
   * Carries the configured TLS material, a client certificate included. Node's
   * global `fetch` is undici's and ignores an `https.Agent`; a dispatcher is
   * the only way to have it present one. Absent for a plain `http` address.
   */
  dispatcher?: Dispatcher;
}
/**
 * Raised when the detonation service is unreachable or answers an error. The
 * `statusCode` is the service's, so routes can pass through a 404 for an
 * unknown task rather than flattening everything to a 500.
 *
 * `code` is the short machine-readable name the service put in its error body
 * (`error`), when it sent a valid one. The status classifies first: the same
 * code can mean different things behind different statuses, and a service that
 * sends no code at all must still be handled.
 */
export class DetonateServiceError extends Error {
  constructor(message: string, public readonly statusCode: number, public readonly code?: string) {
    super(message);
    this.name = 'DetonateServiceError';
  }
}

/**
 * The service cannot be reached at all (connection refused, DNS, timeout).
 * Distinct from 502, which means it answered badly: callers and the UI can tell
 * "the sandbox is down, try later" from "the sandbox misbehaved".
 */
export const DETONATE_SANDBOX_UNAVAILABLE_STATUS = 503;

/**
 * Statuses a caller can act on keep their code; anything else is an outage to
 * the analyst. 409 is a duplicate hash and 422 a request the service rejected,
 * both of which the analyst can see and act on.
 */
const ACTIONABLE_STATUSES = new Set([400, 404, 409, 422, 429, 501]);

export const toDetonateStatusCode = (status: number): number =>
  ACTIONABLE_STATUSES.has(status) ? status : 502;

/** The service names a refusal with a short machine word in `error`; free text there is ignored. */
const ERROR_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

const readServiceErrorCode = (body: string): string | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const code =
    typeof parsed === 'object' && parsed !== null
      ? (parsed as { error?: unknown }).error
      : undefined;
  return typeof code === 'string' && ERROR_CODE_PATTERN.test(code) ? code : undefined;
};

export interface DetonateTaskSearchQuery {
  /** An ES `query_string`, evaluated by the service against its task index. */
  query_string?: string;
  offset?: number;
  size?: number;
  order?: 'asc' | 'desc';
}

export interface DetonateClient {
  healthcheck(): Promise<{ status: string }>;
  /** `request` is the multipart `request_json` field. */
  submitFile(
    request: DetonateBaseRequest,
    file: { filename: string; body: Buffer }
  ): Promise<DetonateTask>;
  submitHash(request: DetonateHashRequest): Promise<DetonateTask>;
  /**
   * A read right after submit can 404 while the service indexes the task, so
   * callers that just submitted treat a 404 as "not yet", not "gone".
   */
  getTask(taskId: string): Promise<DetonateTask>;
  getTaskUpdates(taskId: string): Promise<DetonateTaskUpdate[]>;
  getTaskAlerts(
    taskId: string,
    kind: DetonateAlertKind,
    limit?: number
  ): Promise<DetonateAlertDoc[]>;
  listTasks(query?: DetonateTaskSearchQuery): Promise<DetonateTaskSearchResponse>;
  /** The newest runs of one sample, before any Kibana-side space filtering. */
  findTasksByHash(sha256: string, size?: number): Promise<DetonateTask[]>;
  /**
   * One of a run's plain-text logs. Answers `{ available: false }` when the
   * sandbox has not written it (the service's not-written 404); any other 404
   * (unknown task) is still raised, so the route can tell the two apart.
   */
  getTaskLog(taskId: string, logType: DetonateLogType): Promise<DetonateTaskLog>;
}

export const createDetonateClient = ({
  baseUrl,
  requestTimeoutMs,
  logger,
  dispatcher,
}: DetonateClientOptions): DetonateClient => {
  const url = (path: string) => `${baseUrl.replace(/\/$/, '')}${API_PREFIX}${path}`;

  /** `dispatcher` is not part of the DOM `RequestInit` type, which is all the global `fetch` types declare. */
  interface DispatchInit extends RequestInit {
    dispatcher?: Dispatcher;
  }

  /**
   * Every call is bounded by an AbortSignal. Without it an unreachable service
   * hangs the Kibana request until the client gives up, and the analyst sees a
   * spinner with no explanation.
   *
   * Resolves with whatever the service answered, error statuses included: the
   * one read whose 404 has a second meaning (a log the sandbox never wrote)
   * has to see the error body before it is flattened.
   */
  const send = async (path: string, init?: RequestInit): Promise<Response> => {
    const target = url(path);
    const signal = timeoutSignal(requestTimeoutMs);

    try {
      try {
        const requestInit: DispatchInit = { ...init, signal, dispatcher };
        return await fetch(target, requestInit);
      } catch (error) {
        const reason =
          error instanceof Error && error.name === 'TimeoutError'
            ? `did not respond within ${requestTimeoutMs}ms`
            : `is unreachable (${error instanceof Error ? error.message : String(error)})`;
        // The URL is operator-supplied configuration, so it is safe to log for
        // diagnosis, but it never reaches the analyst-facing response body.
        logger.error(`Detonation service at ${target} ${reason}`);
        throw new DetonateServiceError(
          `The detonation sandbox is unavailable: the service ${reason}.`,
          DETONATE_SANDBOX_UNAVAILABLE_STATUS
        );
      }
    } finally {
      signal.dispose();
    }
  };

  /** Log an error answer and flatten it to the one message the routes pass through. */
  const serviceError = (target: string, response: Response, body: string): DetonateServiceError => {
    logger.error(`Detonation service ${target} answered ${response.status}: ${body.slice(0, 500)}`);
    return new DetonateServiceError(
      `The detonation service answered ${response.status}.`,
      toDetonateStatusCode(response.status),
      readServiceErrorCode(body)
    );
  };

  const call = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const target = url(path);
    const response = await send(path, init);
    if (!response.ok) {
      throw serviceError(target, response, await response.text().catch(() => ''));
    }
    return (await response.json()) as T;
  };

  /**
   * True when a 404 body carries exactly the detail that means "the sandbox
   * never wrote this log". Any other detail (an unknown task, a future meaning)
   * stays an ordinary error instead of being read as an empty log.
   */
  const isNotWritten = (response: Response, body: string, logType: DetonateLogType): boolean => {
    if (response.status !== 404) return false;
    let detail: unknown;
    try {
      detail = (JSON.parse(body) as { detail?: unknown } | null)?.detail;
    } catch {
      return false;
    }
    return detail === DETONATE_LOG_NOT_WRITTEN_DETAILS[logType];
  };

  /** Cap the log at the shared ceiling so a runaway sample cannot answer an unbounded body. */
  const capLog = (log: string): DetonateTaskLog => ({
    available: true,
    log: log.slice(0, DETONATE_LOG_MAX_CHARS),
    truncated: log.length > DETONATE_LOG_MAX_CHARS,
  });

  const listTasks = async (query: DetonateTaskSearchQuery = {}) => {
    const params = new URLSearchParams();
    if (query.query_string) params.set('query_string', query.query_string);
    if (query.offset !== undefined) params.set('offset', String(query.offset));
    if (query.size !== undefined) params.set('size', String(query.size));
    if (query.order) params.set('order', query.order);
    const qs = params.toString();
    const page = await call<DetonateTaskSearchResponse>(`/tasks${qs ? `?${qs}` : ''}`);
    return { ...page, tasks: page.tasks.map(redactDetonateTask) };
  };

  return {
    healthcheck: () => call<{ status: string }>('/healthcheck'),

    submitFile: async (request, file) => {
      // `POST /submit-file` is multipart: a `request_json` field plus the
      // sample itself. The field name is the service's, not a choice.
      const form = new FormData();
      form.set('request_json', JSON.stringify(request));
      form.set('sample_file', new Blob([new Uint8Array(file.body)]), file.filename);
      return redactDetonateTask(
        await call<DetonateTask>('/submit-file', { method: 'POST', body: form })
      );
    },

    submitHash: async (request) =>
      redactDetonateTask(
        await call<DetonateTask>('/submit-hash', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(request),
        })
      ),

    getTask: async (taskId) =>
      redactDetonateTask(await call<DetonateTask>(`/tasks/${encodeURIComponent(taskId)}`)),

    getTaskUpdates: async (taskId) =>
      (await call<DetonateTaskUpdate[]>(`/tasks/${encodeURIComponent(taskId)}/updates`)).map(
        (update) => ({ ...update, task: redactDetonateTask(update.task) })
      ),

    getTaskAlerts: (taskId, kind, limit) =>
      call<DetonateAlertDoc[]>(
        `/tasks/${encodeURIComponent(taskId)}/${kind}${
          limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : ''
        }`
      ),

    listTasks,

    findTasksByHash: async (sha256, size = 10) =>
      (
        await listTasks({
          query_string: `sample_hash:${quoteQueryValue(sha256.toLowerCase())}`,
          size,
          order: 'desc',
        })
      ).tasks,

    getTaskLog: async (taskId, logType) => {
      const path = `/tasks/${encodeURIComponent(taskId)}/${logType}-log`;
      const target = url(path);
      const response = await send(path);
      if (!response.ok) {
        const body = await response.text().catch(() => '');
        if (isNotWritten(response, body, logType)) return { available: false };
        throw serviceError(target, response, body);
      }
      return capLog(await response.text());
    },
  };
};
