/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { EsClient } from '@kbn/scout-security';
import { expectStatus, poll, PollTimeoutError, type SpaceArgs } from './api';
import { spaceUrl } from './url';

export const GAP_INDICATOR_INDEX = 'ai-index-idx-security-investigations';
export const ELSER_DOWNLOAD_TIMEOUT_MS = 300_000;
/** Errors ELSER returns until it can embed: while it downloads, then while its deployment starts. */
const ELSER_NOT_READY = [
  'Model download task is currently running',
  'not allocated to any nodes',
  'timed out',
  // On a fresh stack the model's own index can still be starting.
  'no_shard_available_action_exception',
];

export const gapIndicatorId = (name: string): string => `${name}-gap`;

/** Matches `logs-*-*`, so it gets ECS mappings and the worker can read it for the backtest. */
export const gapEventsIndex = (name: string): string => `logs-${name}-events`;

/** The review marks the gap processed through Context Engine, which is off by default. */
export const enableContextEngineInSpace = async ({
  apiClient,
  headers,
  spaceId,
}: SpaceArgs): Promise<void> => {
  const response = await apiClient.post(spaceUrl('internal/kibana/settings', spaceId), {
    headers: { ...headers, 'kbn-xsrf': 'true' },
    responseType: 'json',
    body: { changes: { 'contextEngine:enabled': true } },
  });
  expectStatus('Turn on Context Engine in the space', response);
};

/**
 * Writes a pending coverage gap for the space, in the shape `write_coverage_kis.ts` of Hunt Watch
 * writes, waiting out the time ELSER needs to embed it on a fresh cluster.
 */
export const writeCoverageGap = async ({
  esClient,
  spaceId,
  indicatorId,
  title,
  description,
  content,
  technique,
  timeoutMs = ELSER_DOWNLOAD_TIMEOUT_MS,
  intervalMs = 5_000,
}: {
  esClient: EsClient;
  spaceId: string;
  indicatorId: string;
  title: string;
  description: string;
  content: string;
  technique: string;
  timeoutMs?: number;
  intervalMs?: number;
}): Promise<void> => {
  const now = new Date().toISOString();
  // Other errors can also read `timed out`, so a wait that runs out reports the last one retried.
  let lastRetried = '';
  try {
    await poll(
      'ELSER to embed the gap indicator',
      async () => {
        try {
          await esClient.index({
            index: GAP_INDICATOR_INDEX,
            id: indicatorId,
            refresh: 'wait_for',
            document: {
              '@timestamp': now,
              id: indicatorId,
              updated_at: now,
              type: 'security.coverage',
              title,
              description,
              content,
              tags: ['consumer:detection', 'status:pending', 'watch:hunt'],
              attributes: { status: 'pending', technique, watch_id: 'hunt', space_id: spaceId },
            },
          });
          return true;
        } catch (error) {
          if (!ELSER_NOT_READY.some((message) => String(error).includes(message))) {
            throw error;
          }
          lastRetried = String(error);
          return undefined;
        }
      },
      { timeoutMs, intervalMs }
    );
  } catch (error) {
    if (error instanceof PollTimeoutError) {
      throw new PollTimeoutError(`${error.message}. Last retried error: ${lastRetried}`);
    }
    throw error;
  }
};

export const readGapStatus = async (
  esClient: EsClient,
  indicatorId: string
): Promise<string | undefined> => {
  const { _source: source } = await esClient.get<{ attributes?: { status?: string } }>({
    index: GAP_INDICATOR_INDEX,
    id: indicatorId,
  });
  return source?.attributes?.status;
};
