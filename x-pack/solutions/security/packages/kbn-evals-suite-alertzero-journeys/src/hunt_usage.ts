/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ChainTrace } from '@kbn/alertzero-journey-harness';
import { ALERTZERO_HUNT_SWEEP_TELEMETRY_PLUGIN_ID } from '@kbn/alertzero-common';
import type { EsClient } from '@kbn/scout';
import { modelKeyOf } from './pricing';

const HUNT_EXECUTE_WORKFLOW_ID = 'system-security-hunt-execute';
const TOKEN_USAGE_INDEX = '.kibana-inference-token-usage';
const MAX_ROWS = 10_000;

interface TokenUsageRow {
  token_usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cached_tokens?: number;
    cache_write_tokens?: number;
  };
  inference: { connector_id: string };
}

/** What the run record says about the token usage rows of the hunt. */
export interface HuntUsageRecord {
  rows: number;
  attributed: boolean;
  connector_ids?: string[];
  read_error?: string;
}

/**
 * Gives the hunt-execute run the usage of the run's hunt rows in the token usage log: its route
 * calls the model, so the execution has none. A row names no execution, so the rows are only
 * attributed to a trace with one such run, and only when all of them are of the priced model.
 */
export const addHuntUsage = async ({
  esClient,
  trace,
  spaceId,
  since,
  model,
}: {
  esClient: EsClient;
  trace: ChainTrace;
  spaceId: string;
  since: string;
  model: string;
}): Promise<{ trace: ChainTrace; record: HuntUsageRecord }> => {
  const hunts = trace.nodes.filter(({ workflowId }) => workflowId === HUNT_EXECUTE_WORKFLOW_ID);
  // A run that reports usage is counted from that, never from the rows too.
  if (hunts.length === 0 || hunts.some(({ usage }) => usage)) {
    return { trace, record: { rows: 0, attributed: false } };
  }
  try {
    // Only speeds up visibility: the rows of a settled chain are searchable without it soon after.
    await esClient.indices
      .refresh({ index: TOKEN_USAGE_INDEX, ignore_unavailable: true })
      .catch(() => {});
    const { hits } = await esClient.search<TokenUsageRow>({
      index: TOKEN_USAGE_INDEX,
      ignore_unavailable: true,
      size: MAX_ROWS,
      track_total_hits: true,
      query: {
        bool: {
          filter: [
            { term: { 'inference.feature_id': ALERTZERO_HUNT_SWEEP_TELEMETRY_PLUGIN_ID } },
            { term: { 'inference.space_id': spaceId } },
            { range: { '@timestamp': { gte: since } } },
          ],
        },
      },
    });
    const rows = hits.hits.flatMap(({ _source }) => (_source ? [_source] : []));
    const total = typeof hits.total === 'number' ? hits.total : hits.total?.value;
    // The connector id is the endpoint the run pinned; a row's model id is the provider's wording.
    const connectorIds = [...new Set(rows.map((row) => row.inference.connector_id))];
    const attributed =
      hunts.length === 1 &&
      rows.length > 0 &&
      rows.length === total &&
      connectorIds.every((id) => modelKeyOf(id) === modelKeyOf(model));
    const record = {
      rows: rows.length,
      attributed,
      ...(rows.length > 0 ? { connector_ids: connectorIds } : {}),
    };
    if (!attributed) {
      return { trace, record };
    }
    const sum = (read: (usage: TokenUsageRow['token_usage']) => number | undefined) =>
      rows.reduce((acc, { token_usage: usage }) => acc + (read(usage) ?? 0), 0);
    const usage = {
      inputTokens: sum((row) => row.prompt_tokens),
      outputTokens: sum((row) => row.completion_tokens),
      cachedTokens: sum((row) => row.cached_tokens),
      cacheWriteTokens: sum((row) => row.cache_write_tokens),
      totalTokens: sum((row) => row.total_tokens),
    };
    return {
      trace: {
        ...trace,
        nodes: trace.nodes.map((node) => (node === hunts[0] ? { ...node, usage } : node)),
      },
      record,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { trace, record: { rows: 0, attributed: false, read_error: message } };
  }
};
