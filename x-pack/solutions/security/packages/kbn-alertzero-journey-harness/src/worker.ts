/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { randomUUID } from 'crypto';
import {
  ALERTZERO_BALANCED_INFERENCE_FEATURE_ID,
  ALERTZERO_INFERENCE_PARENT_FEATURE_ID,
  ALERTZERO_WORKERS_URL,
  buildServiceAccountUrl,
  buildWorkerUrl,
  getWorkerRoleName,
  getWorkerSettingsDeclaration,
  SECURITY_SERVICE_ACCOUNT_URL,
  SYSTEM_SECURITY_WORKER_IDS,
  WORKER_SERVICE_ACCOUNT_NAMES,
  type ListWorkersResponse,
  type UpdateWorkerRequestBody,
} from '@kbn/alertzero-common';
import type { WorkflowExecutionListDto } from '@kbn/workflows';
import {
  CHILD_NOT_FOUND_POLLS,
  ChildNotFoundError,
  isChainSettled,
  isExecutionMissing,
  readChain,
  runningNodes,
  type ChainTrace,
} from './chain';
import {
  expectStatus,
  INTERNAL_V1_HEADERS,
  isTransientStatus,
  PollTimeoutError,
  poll,
  PUBLIC_API_HEADERS,
  spaceUrl,
  type SpaceArgs,
} from './api';

export type WorkerId = (typeof SYSTEM_SECURITY_WORKER_IDS)[number];
export type WorkerAutonomy = 'manual' | 'assisted' | 'supervised';

/**
 * Whether a worker's PATCH takes `scheduleInterval`, read from its settings declaration: it does
 * when the declaration has the field and the field is not read-only. A worker without it (fixed
 * `every: "1m"`) has a strict schema that rejects the field; a read-only one is refused by the route.
 */
const acceptsScheduleInterval = (workerId: WorkerId): boolean => {
  const { scheduleInterval } = getWorkerSettingsDeclaration(workerId);
  return scheduleInterval !== undefined && scheduleInterval.readOnly !== true;
};

/** What each dispatcher accepts in a PATCH, from its settings declaration. */
export const WORKER_SCHEDULE = Object.fromEntries(
  SYSTEM_SECURITY_WORKER_IDS.map((workerId) => [
    workerId,
    { scheduleInterval: acceptsScheduleInterval(workerId) },
  ])
) as Record<WorkerId, { scheduleInterval: boolean }>;

/** The interval sent where the worker takes one: long enough that no second run joins the chain. */
export const JOURNEY_SCHEDULE_INTERVAL = '24h';
/** The wait for the first execution after the PATCH. */
export const FIRST_EXECUTION_TIMEOUT_MS = 60_000;

/** The worker as the list route reports it, for the failure message. */
const describeWorker = async ({
  apiClient,
  headers,
  spaceId,
  workerId,
}: SpaceArgs & { workerId: WorkerId }): Promise<string> => {
  const listed = await apiClient.get<ListWorkersResponse>(
    spaceUrl(ALERTZERO_WORKERS_URL, spaceId),
    { headers: { ...headers, ...INTERNAL_V1_HEADERS }, responseType: 'json' }
  );
  const worker = listed.body?.workers?.find(({ id }) => id === workerId);
  return JSON.stringify(
    worker
      ? {
          enabled: worker.enabled,
          state: worker.state,
          stateReason: worker.stateReason,
          lastRun: worker.lastRun,
          workflowId: worker.workflowId,
        }
      : `worker ${workerId} not listed (status ${listed.statusCode})`
  );
};

/** The worker's list entry. */
export const readWorker = async ({
  apiClient,
  headers,
  spaceId,
  workerId,
}: SpaceArgs & { workerId: WorkerId }): Promise<ListWorkersResponse['workers'][number]> => {
  const listed = await apiClient.get<ListWorkersResponse>(
    spaceUrl(ALERTZERO_WORKERS_URL, spaceId),
    { headers: { ...headers, ...INTERNAL_V1_HEADERS }, responseType: 'json' }
  );
  expectStatus('List the workers', listed);
  const worker = listed.body.workers.find(({ id }) => id === workerId);
  if (!worker) {
    throw new Error(`Worker ${workerId} is not in the list`);
  }
  return worker;
};

export interface StartedWorker {
  executionId: string;
  /** The service account the worker was enabled with; gone once `withWorker` has torn down. */
  serviceAccountId: string;
  /** Milliseconds from sending the PATCH to the first execution's start. */
  firstExecutionMs: number;
  /** The per-space workflow the worker installed. */
  workflowId: string;
}

/**
 * Enables the worker in the space with a service account, and returns its first execution: the
 * first run of its per-space workflow that started after the PATCH. The caller disables the
 * worker in `finally` with `disableWorker`.
 */
export const startWorker = async ({
  apiClient,
  headers,
  spaceId,
  workerId,
  serviceAccountId,
  autonomy = 'manual',
  timeoutMs = FIRST_EXECUTION_TIMEOUT_MS,
}: SpaceArgs & {
  workerId: WorkerId;
  serviceAccountId: string;
  autonomy?: WorkerAutonomy;
  timeoutMs?: number;
}): Promise<StartedWorker> => {
  const worker = await readWorker({ apiClient, headers, spaceId, workerId });
  const body: UpdateWorkerRequestBody = {
    enabled: true,
    settings: {
      serviceAccountId,
      autonomy,
      ...(WORKER_SCHEDULE[workerId].scheduleInterval
        ? { scheduleInterval: JOURNEY_SCHEDULE_INTERVAL }
        : {}),
    },
    settingsRevision: worker.settingsRevision,
  };
  const patchedAt = Date.now();
  const patched = await apiClient.patch(spaceUrl(buildWorkerUrl(workerId), spaceId), {
    headers: { ...headers, ...INTERNAL_V1_HEADERS },
    responseType: 'json',
    body,
  });
  expectStatus(`Enable worker ${workerId}`, patched);
  const workflowId = `${workerId}-${spaceId}`;
  try {
    const first = await poll(
      `the first execution of ${workflowId}`,
      async () => {
        const response = await apiClient.get<WorkflowExecutionListDto>(
          spaceUrl(`api/workflows/workflow/${workflowId}/executions`, spaceId),
          { headers: { ...headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
        );
        if (isTransientStatus(response.statusCode)) {
          return undefined;
        }
        expectStatus(`List the executions of ${workflowId}`, response);
        // Not the first listed: an earlier run of a worker left in the space does not count.
        return response.body.results
          .filter(({ startedAt }) => Date.parse(startedAt) >= patchedAt)
          .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))[0];
      },
      { timeoutMs, intervalMs: 1_000 }
    );
    return {
      executionId: first.id,
      serviceAccountId,
      firstExecutionMs: Math.max(0, Date.parse(first.startedAt) - patchedAt),
      workflowId,
    };
  } catch (error) {
    const status = await describeWorker({ apiClient, headers, spaceId, workerId });
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}. Worker status: ${status}`
    );
  }
};

const SECURITY_HEADERS = { 'kbn-xsrf': 'true', 'x-elastic-internal-origin': 'kibana' };

/** Creates a service account with the worker's built-in role and returns its id. */
export const createWorkerServiceAccount = async ({
  apiClient,
  headers,
  spaceId,
  workerId,
}: SpaceArgs & { workerId: WorkerId }): Promise<string> => {
  const accountName = WORKER_SERVICE_ACCOUNT_NAMES[workerId];
  const created = await apiClient.post<{ id: string }>(SECURITY_SERVICE_ACCOUNT_URL, {
    headers: { ...headers, ...SECURITY_HEADERS },
    responseType: 'json',
    body: {
      // Unique, so a run never collides with an account that a failed run left behind.
      name: `${accountName}_scout_${randomUUID().slice(0, 8)}`.slice(0, 50),
      description: `Scout ${workerId} (${spaceId})`,
      roles: [getWorkerRoleName(accountName, { isServerless: false })],
    },
  });
  expectStatus('Create the worker service account', created);
  return created.body.id;
};

/** Deletes a service account, and succeeds when it is already gone. */
export const deleteServiceAccount = async ({
  apiClient,
  headers,
  serviceAccountId,
}: Omit<SpaceArgs, 'spaceId'> & { serviceAccountId: string }): Promise<void> => {
  const deleted = await apiClient.delete(`${buildServiceAccountUrl(serviceAccountId)}?force=true`, {
    headers: { ...headers, ...SECURITY_HEADERS },
    responseType: 'json',
  });
  expectStatus('Delete the worker service account', deleted, [200, 204, 404]);
};

/**
 * Reads a service account through the security route. Returns `undefined` when the route answers
 * 404, i.e. the account no longer exists.
 */
export const readServiceAccount = async ({
  apiClient,
  headers,
  serviceAccountId,
}: Omit<SpaceArgs, 'spaceId'> & { serviceAccountId: string }): Promise<unknown> => {
  const response = await apiClient.get(buildServiceAccountUrl(serviceAccountId), {
    headers: { ...headers, ...SECURITY_HEADERS },
    responseType: 'json',
  });
  if (response.statusCode === 404) {
    return undefined;
  }
  expectStatus(`Read service account ${serviceAccountId}`, response);
  return response.body;
};

/** Disables the worker. Its settings stay as they were. */
export const disableWorker = async ({
  apiClient,
  headers,
  spaceId,
  workerId,
}: SpaceArgs & { workerId: WorkerId }): Promise<void> => {
  const patched = await apiClient.patch(spaceUrl(buildWorkerUrl(workerId), spaceId), {
    headers: { ...headers, ...INTERNAL_V1_HEADERS },
    responseType: 'json',
    body: { enabled: false } satisfies UpdateWorkerRequestBody,
  });
  expectStatus(`Disable worker ${workerId}`, patched);
};

const SEARCH_INFERENCE_SETTINGS_PATH = '/internal/search_inference_endpoints/settings';

interface InferenceSettings {
  data?: { features?: Array<{ feature_id: string }> };
}

/**
 * Points the given AlertZero model features of the space, and always the parent feature, at an
 * inference endpoint or connector. The parent is pinned so enabling a worker is not blocked for
 * lack of a model. Defaults to the balanced feature, which the review's agent steps run on.
 */
export const pinModelToEndpoint = async ({
  apiClient,
  headers,
  spaceId,
  endpointId,
  featureIds = [ALERTZERO_BALANCED_INFERENCE_FEATURE_ID],
}: SpaceArgs & {
  endpointId: string;
  featureIds?: readonly string[];
}): Promise<void> => {
  const settingsUrl = spaceUrl(SEARCH_INFERENCE_SETTINGS_PATH, spaceId);
  const settingsHeaders = { ...headers, ...INTERNAL_V1_HEADERS };
  const current = await apiClient.get<InferenceSettings>(settingsUrl, {
    headers: settingsHeaders,
    responseType: 'json',
  });
  expectStatus('Read the inference settings', current);
  const pinned = new Set<string>([ALERTZERO_INFERENCE_PARENT_FEATURE_ID, ...featureIds]);
  const others = (current.body.data?.features ?? []).filter(
    ({ feature_id: featureId }) => !pinned.has(featureId)
  );
  const put = await apiClient.put(settingsUrl, {
    headers: settingsHeaders,
    responseType: 'json',
    body: {
      features: [
        ...others,
        ...[...pinned].map((featureId) => ({
          feature_id: featureId,
          endpoints: [{ id: endpointId }],
        })),
      ],
    },
  });
  expectStatus('Pin the AlertZero features to the model', put);
};

/**
 * Satisfies the worker's `noModel` gate without a model: creates a space-scoped `.gen-ai`
 * connector whose URL resolves nowhere, and pins the space's AlertZero parent inference feature
 * to it. The route that enables a worker refuses with "no AI model is available to you in this
 * space" while that feature has no endpoint; a worker that runs no model step never calls the
 * connector. The same shape as the suite's `setupHuntPrerequisites`, for the workers that do not
 * need hunt's service account.
 */
export const pinModelToConnector = async ({
  apiClient,
  headers,
  spaceId,
}: SpaceArgs): Promise<string> => {
  const connector = await apiClient.post<{ id: string }>(
    spaceUrl('api/actions/connector', spaceId),
    {
      headers: { ...headers, 'kbn-xsrf': 'true' },
      responseType: 'json',
      body: {
        name: `journey-model-${spaceId}`,
        connector_type_id: '.gen-ai',
        config: {
          apiProvider: 'OpenAI',
          apiUrl: 'https://example.invalid/v1',
          defaultModel: 'gpt-4',
        },
        secrets: { apiKey: 'scout-test-key' },
      },
    }
  );
  expectStatus('Create the journey model connector', connector);
  const { id: connectorId } = connector.body;
  await pinModelToEndpoint({
    apiClient,
    headers,
    spaceId,
    endpointId: connectorId,
    featureIds: [],
  });
  return connectorId;
};

/** What hunt's prerequisites leave behind: the account to reuse and how to remove it all. */
export interface WorkerPrerequisites {
  serviceAccountId: string;
  cleanup: () => Promise<void>;
}

/**
 * The wait for the chain to settle before `withWorker` tears down: an async child outlives the
 * run that started it, and it fails once the worker's service account is gone. Ninety seconds,
 * which with the first-run wait (up to two minutes) fits the journey specs' 240s test timeout;
 * a longer wait would be cut by Playwright before the teardown ran. A spec whose children run
 * longer passes `settleTimeoutMs`, and raises its own timeout with it.
 */
export const CHAIN_SETTLE_TIMEOUT_MS = 90_000;
/**
 * The same wait once `run` threw: the test has already failed, and its Playwright timeout keeps
 * running, so the worker and the account must still go before it.
 */
export const FAILED_RUN_SETTLE_TIMEOUT_MS = 20_000;

/** Receives what the teardown has to say: which runs were still open when the wait ran out. */
export type TeardownLog = (message: string) => void;

const logToStderr: TeardownLog = (message) => process.stderr.write(`${message}\n`);

/**
 * Waits until every run below `started.executionId` ended, for at most `timeoutMs`. On a timeout
 * it reports the runs still open through `log` and returns: the caller's teardown goes on, and
 * the test that needed those runs has already failed.
 */
export const waitForChainToSettle = async ({
  timeoutMs = CHAIN_SETTLE_TIMEOUT_MS,
  intervalMs = 5_000,
  log = logToStderr,
  ...args
}: SpaceArgs & {
  started: StartedWorker;
  timeoutMs?: number;
  intervalMs?: number;
  log?: TeardownLog;
}): Promise<void> => {
  let last: ChainTrace | undefined;
  const notFoundCounts = new Map<string, number>();
  const shortReadCounts = new Map<string, number>();
  try {
    // The run itself is gone (its space deleted, its history purged): nothing below it is readable.
    if (await isExecutionMissing({ ...args, executionId: args.started.executionId })) {
      return;
    }
    await poll(
      `the chain of ${args.started.executionId} to settle before teardown`,
      async () => {
        last = await readChain({
          ...args,
          rootExecutionId: args.started.executionId,
          notFoundCounts,
          shortReadCounts,
        });
        return last && isChainSettled(last) ? last : undefined;
      },
      { timeoutMs, intervalMs }
    );
  } catch (error) {
    if (error instanceof ChildNotFoundError) {
      // A child was purged while the chain was open: it never settles, so wait for nothing more.
      log(
        `[alertzero-journey-harness] the chain of ${args.started.executionId} lost the run ${error.executionId}, which reads 404 on ${CHILD_NOT_FOUND_POLLS} consecutive polls; tearing down`
      );
      return;
    }
    if (!(error instanceof PollTimeoutError)) {
      throw error;
    }
    const open = last ? runningNodes(last) : [];
    const stillOpen =
      open.length > 0
        ? open
            .map(
              ({ executionId, workflowId, status }) => `${executionId} (${workflowId}, ${status})`
            )
            .join(', ')
        : 'unknown, the last read was transient';
    log(
      `[alertzero-journey-harness] the chain of ${args.started.executionId} did not settle in ${timeoutMs}ms; tearing down with runs still open: ${stillOpen}`
    );
  }
};

/**
 * Starts the worker, runs `run` with its first execution, and tears down in `finally`: first it
 * waits for the chain below the first execution to settle (`settleTimeoutMs`, see
 * `CHAIN_SETTLE_TIMEOUT_MS`; pass 0 to skip the wait), then the worker is disabled and the
 * service account is deleted, so no async child is cut short. Hunt passes `prerequisites`
 * (`setupHuntPrerequisites`), whose account is reused and cleaned up; every other worker gets its
 * own account.
 */
export const withWorker = async <T>(
  {
    prerequisites,
    settleTimeoutMs,
    settleIntervalMs,
    log,
    ...args
  }: SpaceArgs & {
    workerId: WorkerId;
    autonomy?: WorkerAutonomy;
    timeoutMs?: number;
    prerequisites?: () => Promise<WorkerPrerequisites>;
    settleTimeoutMs?: number;
    settleIntervalMs?: number;
    log?: TeardownLog;
  },
  run: (started: StartedWorker) => Promise<T>
): Promise<T> => {
  const { apiClient, headers, spaceId, workerId } = args;
  const prepared = await prerequisites?.();
  let serviceAccountId = prepared?.serviceAccountId;
  let enableSent = false;
  let started: StartedWorker | undefined;
  let runFailed = false;
  try {
    serviceAccountId ??= await createWorkerServiceAccount({
      apiClient,
      headers,
      spaceId,
      workerId,
    });
    enableSent = true;
    started = await startWorker({ ...args, serviceAccountId });
    return await run(started);
  } catch (error) {
    runFailed = true;
    throw error;
  } finally {
    try {
      if (started && settleTimeoutMs !== 0) {
        await waitForChainToSettle({
          apiClient,
          headers,
          spaceId,
          started,
          // After a failed run the test's own deadline is close: wait briefly, not the full default.
          timeoutMs: runFailed
            ? Math.min(settleTimeoutMs ?? Infinity, FAILED_RUN_SETTLE_TIMEOUT_MS)
            : settleTimeoutMs,
          ...(settleIntervalMs !== undefined ? { intervalMs: settleIntervalMs } : {}),
          ...(log ? { log } : {}),
        });
      }
    } finally {
      try {
        if (enableSent) {
          await disableWorker({ apiClient, headers, spaceId, workerId });
        }
      } finally {
        if (prepared) {
          await prepared.cleanup();
        } else if (serviceAccountId) {
          await deleteServiceAccount({ apiClient, headers, serviceAccountId });
        }
      }
    }
  }
};
