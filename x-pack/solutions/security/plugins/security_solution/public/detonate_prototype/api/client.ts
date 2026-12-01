/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/**
 * Detonate prototype — browser-side API client.
 *
 * Wraps the Kibana proxy routes, not the detonation service. The browser never
 * learns the service's address: that is operator configuration read on the
 * server, and keeping it there is the reason these routes exist at all.
 *
 * Both analyst surfaces that run in the browser (the Detonate page and the
 * alert action) go through this module, so the API version header and the
 * request shapes are written once.
 */

import type { HttpSetup } from '@kbn/core/public';

import {
  DETONATE_HEALTHCHECK_PATH,
  DETONATE_RUNS_GROUPS_PATH,
  DETONATE_RUNS_PATH,
  DETONATE_RUNS_STATS_PATH,
  DETONATE_SUBMIT_FILE_PATH,
  DETONATE_SUBMIT_HASH_PATH,
  DETONATE_TASKS_PATH,
  DETONATE_USAGE_PATH,
  detonateRunDiffPath,
  detonateRunLogPath,
  detonateRunRecordPath,
  detonateRunSessionPath,
} from '../../../common/detonate_prototype';
import type {
  DetonateHashRequest,
  DetonateLogType,
  DetonateSubmitOrigin,
  DetonateTaskLog,
  DetonateUsage,
  DetonateRunDiffEmpty,
  DetonateRunDiffResult,
  DetonateRunSessionResult,
  DetonateTask,
  DetonateTaskSearchResponse,
  DetonateTaskUpdate,
  DetonationRecord,
  DetonationRunGroupsQuery,
  DetonationRunGroupsResponse,
  DetonationRunsQuery,
  DetonationRunsResponse,
  DetonationRunStatsQuery,
  DetonationRunStatsResponse,
} from '../../../common/detonate_prototype';

/** Every prototype route is registered at version 1. */
const VERSION = { version: '1' } as const;

export interface SubmitFileParams {
  file: File;
  /** Same optional fields the hash path sends; omitted ones use service defaults. */
  tags?: string[];
  vm_os_family?: string;
  origin?: DetonateSubmitOrigin;
}

export type SubmitHashParams = DetonateHashRequest & { origin?: DetonateSubmitOrigin };

export const detonateApi = {
  healthcheck: (http: HttpSetup, signal?: AbortSignal) =>
    http.get<{ status: string }>(DETONATE_HEALTHCHECK_PATH, { version: VERSION.version, signal }),

  /** The space's month-to-date usage against its allowance. */
  getUsage: (http: HttpSetup, signal?: AbortSignal) =>
    http.get<DetonateUsage>(DETONATE_USAGE_PATH, { version: VERSION.version, signal }),

  submitHash: (http: HttpSetup, request: SubmitHashParams, signal?: AbortSignal) =>
    http.post<DetonateTask>(DETONATE_SUBMIT_HASH_PATH, {
      version: VERSION.version,
      body: JSON.stringify(request),
      signal,
    }),

  /**
   * Multipart, to match the service's `POST /submit-file`. The options ride in
   * a `request_json` form field rather than as separate parts, which is what
   * the real service expects — flattening them into form fields would work
   * against the proxy and fail against the service.
   */
  submitFile: (
    http: HttpSetup,
    { file, ...requestOptions }: SubmitFileParams,
    signal?: AbortSignal
  ) => {
    const body = new FormData();
    body.append('sample_file', file);
    body.append('sample_filename', file.name);
    // Same optional fields the hash path sends as its JSON body, serialized
    // into the multipart `request_json` part — one contract for both submit
    // modes.
    if (Object.keys(requestOptions).length > 0) {
      body.append('request_json', JSON.stringify(requestOptions));
    }

    return http.post<DetonateTask>(DETONATE_SUBMIT_FILE_PATH, {
      version: VERSION.version,
      body,
      // Let the browser set the multipart boundary; a hand-set Content-Type
      // omits it and the server cannot parse the request.
      headers: { 'Content-Type': undefined },
      signal,
    });
  },

  getTask: (http: HttpSetup, taskId: string, signal?: AbortSignal) =>
    http.get<DetonateTask>(`${DETONATE_TASKS_PATH}/${encodeURIComponent(taskId)}`, {
      version: VERSION.version,
      signal,
    }),

  getTaskUpdates: (http: HttpSetup, taskId: string, signal?: AbortSignal) =>
    http.get<DetonateTaskUpdate[]>(`${DETONATE_TASKS_PATH}/${encodeURIComponent(taskId)}/updates`, {
      version: VERSION.version,
      signal,
    }),

  /**
   * One of a run's plain-text logs. `{ available: false }` is a normal answer
   * (the sandbox has not written the log), not an error. A 404 here means the
   * route found no run in this space, or the service no longer knows the run.
   */
  getTaskLog: (http: HttpSetup, taskId: string, logType: DetonateLogType, signal?: AbortSignal) =>
    http.get<DetonateTaskLog>(detonateRunLogPath(taskId, logType), {
      version: VERSION.version,
      signal,
    }),

  listTasks: (
    http: HttpSetup,
    query: { query_string?: string; offset?: number; size?: number },
    signal?: AbortSignal
  ) =>
    http.get<DetonateTaskSearchResponse>(DETONATE_TASKS_PATH, {
      version: VERSION.version,
      query,
      signal,
    }),

  /** Runs from the results store, filtered, sorted and paged by the server. */
  searchRuns: (http: HttpSetup, query: DetonationRunsQuery, signal?: AbortSignal) =>
    http.get<DetonationRunsResponse>(DETONATE_RUNS_PATH, {
      version: VERSION.version,
      query: { ...query },
      signal,
    }),

  /** The dashboard's aggregates over the same filtered runs as the table. */
  getRunStats: (http: HttpSetup, query: DetonationRunStatsQuery, signal?: AbortSignal) =>
    http.get<DetonationRunStatsResponse>(DETONATE_RUNS_STATS_PATH, {
      version: VERSION.version,
      query: { ...query },
      signal,
    }),

  /** One page of run groups for a group-by field, under the same filters as the table. */
  getRunGroups: (http: HttpSetup, query: DetonationRunGroupsQuery, signal?: AbortSignal) =>
    http.get<DetonationRunGroupsResponse>(DETONATE_RUNS_GROUPS_PATH, {
      version: VERSION.version,
      query: { ...query },
      signal,
    }),

  /** Runs→alerts reverse index: every run started from one alert. */
  listTasksForAlert: (http: HttpSetup, alertId: string, signal?: AbortSignal) =>
    http.get<DetonateTaskSearchResponse>(
      `${DETONATE_TASKS_PATH}/alert/${encodeURIComponent(alertId)}`,
      { version: VERSION.version, signal }
    ),

  /**
   * Session View config for a run: copies its process events into the space's
   * sandbox stream (idempotent) and returns the tree root + time floor.
   */
  getRunSession: (http: HttpSetup, taskId: string, signal?: AbortSignal) =>
    http.get<DetonateRunSessionResult>(detonateRunSessionPath(taskId), {
      version: VERSION.version,
      signal,
    }),

  /**
   * The run as one flat record, including the indicators read off its alerts.
   * The indicator arrays are absent when no alert read succeeded.
   */
  getRunRecord: (http: HttpSetup, taskId: string, signal?: AbortSignal) =>
    http.get<DetonationRecord>(detonateRunRecordPath(taskId), {
      version: VERSION.version,
      signal,
    }),

  /**
   * Behavior diff for a run against a prior run of the same sample (N2).
   * `against` omitted: the route picks the most recent earlier completed run
   * of the same hash in this space, and answers a null-shaped result when
   * there is none (a first run diffed against nothing).
   */
  getRunDiff: (http: HttpSetup, taskId: string, against?: string, signal?: AbortSignal) =>
    http.get<DetonateRunDiffResult | DetonateRunDiffEmpty>(detonateRunDiffPath(taskId), {
      version: VERSION.version,
      ...(against ? { query: { against } } : {}),
      signal,
    }),
};
