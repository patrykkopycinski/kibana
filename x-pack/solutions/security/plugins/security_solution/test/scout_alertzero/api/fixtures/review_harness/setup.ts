/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  ALERTZERO_BALANCED_INFERENCE_FEATURE_ID,
  ALERTZERO_WORKERS_URL,
  buildWorkerUrl,
  type ListWorkersResponse,
  type UpdateWorkerRequestBody,
} from '@kbn/alertzero-common';
import { pinModelToEndpoint } from '@kbn/alertzero-journey-harness';
import { spaceUrl } from '../helpers';
import { expectStatus, INTERNAL_V1_HEADERS, type SpaceArgs, type WorkerId } from './api';

// One copy of the account and model helpers, shared with the journey harness.
export {
  createWorkerServiceAccount,
  deleteServiceAccount,
  pinModelToEndpoint,
} from '@kbn/alertzero-journey-harness';

/**
 * Points the given AlertZero model features of the space at the LLM proxy and returns the
 * connector id. Defaults to the balanced feature, which the rule tuning diagnosis runs on.
 */
export const pinModelToProxy = async ({
  apiClient,
  headers,
  spaceId,
  proxyPort,
  featureIds = [ALERTZERO_BALANCED_INFERENCE_FEATURE_ID],
}: SpaceArgs & {
  proxyPort: number;
  featureIds?: readonly string[];
}): Promise<string> => {
  const connector = await apiClient.post<{ id: string }>(
    spaceUrl('api/actions/connector', spaceId),
    {
      headers,
      responseType: 'json',
      body: {
        name: `scout-rule-tuning-proxy-${spaceId}`,
        connector_type_id: '.gen-ai',
        config: {
          apiProvider: 'OpenAI',
          apiUrl: `http://localhost:${proxyPort}`,
          defaultModel: 'gpt-4',
        },
        secrets: { apiKey: 'scout-test-key' },
      },
    }
  );
  expectStatus('Create the proxy connector', connector);
  const { id: connectorId } = connector.body;
  await pinModelToEndpoint({ apiClient, headers, spaceId, endpointId: connectorId, featureIds });
  return connectorId;
};

/** Enables or disables a worker in the space, with its settings when given. */
export const setWorker = async ({
  apiClient,
  headers,
  spaceId,
  workerId,
  enabled,
  settings,
}: SpaceArgs & {
  workerId: WorkerId;
  enabled: boolean;
  settings?: {
    serviceAccountId: string;
    autonomy: 'manual' | 'assisted' | 'supervised';
    scheduleInterval?: string;
  };
}): Promise<void> => {
  const listed = await apiClient.get<ListWorkersResponse>(
    spaceUrl(ALERTZERO_WORKERS_URL, spaceId),
    {
      headers: { ...headers, ...INTERNAL_V1_HEADERS },
      responseType: 'json',
    }
  );
  expectStatus('List the workers', listed);
  const worker = listed.body.workers.find(({ id }) => id === workerId);
  const body: UpdateWorkerRequestBody = {
    enabled,
    ...(settings ? { settings, settingsRevision: worker?.settingsRevision ?? null } : {}),
  };
  // Enabling schedules the worker, and its first run starts at once.
  const patched = await apiClient.patch(spaceUrl(buildWorkerUrl(workerId), spaceId), {
    headers: { ...headers, ...INTERNAL_V1_HEADERS },
    responseType: 'json',
    body,
  });
  expectStatus(`${enabled ? 'Enable' : 'Disable'} worker ${workerId}`, patched);
};
