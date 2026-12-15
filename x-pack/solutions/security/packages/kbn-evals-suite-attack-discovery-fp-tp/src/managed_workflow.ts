/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { HttpHandler } from '@kbn/core/public';
import { PUBLIC_API_VERSION } from './constants';

interface HttpErrorShape {
  status?: unknown;
  response?: { status?: unknown };
}

// The evals `fetch` fixture throws `KbnClientRequesterError` (`status`); core's fetch throws
// `HttpFetchError` (`response.status`).
const isNotFound = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const { status, response } = error as HttpErrorShape;
  return status === 404 || response?.status === 404;
};

/**
 * Reads the managed workflow, retrying a 404 for a while. Kibana installs the managed
 * workflow definitions in the background after startup, so on a freshly booted stack the
 * workflow can be missing for a short time. Other errors are thrown at once.
 */
export const readManagedWorkflow = async (
  fetch: HttpHandler,
  workflowId: string,
  { maxAttempts = 20, retryDelayMs = 3000 }: { maxAttempts?: number; retryDelayMs?: number } = {}
): Promise<{ enabled: boolean }> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch<{ enabled: boolean }>(
        `/api/workflows/workflow/${encodeURIComponent(workflowId)}`,
        {
          method: 'GET',
          version: PUBLIC_API_VERSION,
          headers: { 'elastic-api-version': PUBLIC_API_VERSION },
        }
      );
    } catch (error) {
      if (!isNotFound(error) || attempt >= maxAttempts) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
};
