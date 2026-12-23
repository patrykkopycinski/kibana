/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ApiClientFixture } from '@kbn/scout-security';
import { spaceUrl } from './url';

export const INTERNAL_V1_HEADERS = {
  'kbn-xsrf': 'true',
  'x-elastic-internal-origin': 'kibana',
  'elastic-api-version': '1',
};

/**
 * For the public workflow routes (`/api/workflows/...`), which are registered at `2023-10-31`
 * only. Spread AFTER the caller's headers: the journey specs pass the internal v1 headers for
 * the AlertZero worker routes, and a public route answers
 * `Invalid version. Received "1", expected a valid date string` to them.
 */
export const PUBLIC_API_HEADERS = {
  'elastic-api-version': '2023-10-31',
} as const;

/** A space, and the user the calls in it are made as. */
export interface SpaceArgs {
  apiClient: ApiClientFixture;
  headers: Record<string, string>;
  spaceId: string;
}

export const expectStatus = <TBody>(
  what: string,
  { statusCode, body }: { statusCode: number; body: TBody },
  accepted: number[] = [200]
): void => {
  if (!accepted.includes(statusCode)) {
    throw new Error(`${what}: status ${statusCode} ${JSON.stringify(body)}`);
  }
};

/** True for statuses a poll waits out: a route or object that is not there yet, or a server error. */
export const isTransientStatus = (statusCode: number): boolean =>
  statusCode === 404 || statusCode >= 500;

/** Thrown by `poll` when `read` stayed undefined for the whole `timeoutMs`. */
export class PollTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PollTimeoutError';
  }
}

/** Runs before each poll of a wait, and throws to fail the wait early. */
export type PollHook = () => void | Promise<void>;

export const poll = async <T>(
  what: string,
  read: () => Promise<T | undefined>,
  {
    timeoutMs,
    intervalMs = 2_000,
    onPoll,
  }: { timeoutMs: number; intervalMs?: number; onPoll?: () => void | Promise<void> }
): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await onPoll?.();
    const value = await read();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new PollTimeoutError(`Timed out after ${timeoutMs}ms waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
};

export { spaceUrl };
