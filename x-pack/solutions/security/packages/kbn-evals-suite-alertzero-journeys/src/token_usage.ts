/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  GENERATION_WORKFLOW_ID,
  type ChainNode,
  type ChainTrace,
} from '@kbn/alertzero-journey-harness';
import {
  ALERTZERO_AD_GENERATION_TELEMETRY_PLUGIN_ID,
  ALERTZERO_HUNT_SWEEP_TELEMETRY_PLUGIN_ID,
} from '@kbn/alertzero-common';
import type { EsClient } from '@kbn/scout';
import { modelKeyOf } from './pricing';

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

/** A workflow whose model calls only the token usage log has, and the feature its rows carry. */
export interface UsageSource {
  workflowId: string;
  featureId: string;
}

export const HUNT_USAGE: UsageSource = {
  workflowId: 'system-security-hunt-execute',
  featureId: ALERTZERO_HUNT_SWEEP_TELEMETRY_PLUGIN_ID,
};

export const GENERATION_USAGE: UsageSource = {
  workflowId: GENERATION_WORKFLOW_ID,
  featureId: ALERTZERO_AD_GENERATION_TELEMETRY_PLUGIN_ID,
};

/** What the run record says about the token usage rows of one workflow. */
export interface TokenUsageRecord {
  rows: number;
  /** The batches the run fanned out to, each with at least one model call. */
  batches?: number;
  attributed: boolean;
  connector_ids?: string[];
  read_error?: string;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Gives the source's run the usage of its rows in the token usage log: the model is called from
 * Kibana code, so the execution has none. A row names no execution, so the rows are only
 * attributed to a trace with one such run, and only when all of them are of the priced model.
 * Rows are written without the caller waiting, so with `readBatches` there must also be at least
 * one row per batch.
 */
export const addTokenUsage = async ({
  esClient,
  trace,
  spaceId,
  since,
  model,
  source,
  readBatches,
}: {
  esClient: EsClient;
  trace: ChainTrace;
  spaceId: string;
  since: string;
  model: string;
  source: UsageSource;
  readBatches?: (run: ChainNode) => Promise<number>;
}): Promise<{ trace: ChainTrace; record: TokenUsageRecord }> => {
  const runs = trace.nodes.filter(({ workflowId }) => workflowId === source.workflowId);
  // A run that reports usage is counted from that, never from the rows too.
  if (runs.length === 0 || runs.some(({ usage }) => usage)) {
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
            { term: { 'inference.feature_id': source.featureId } },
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
    let batches: number | undefined;
    let batchReadError: string | undefined;
    if (readBatches && runs.length === 1) {
      try {
        batches = await readBatches(runs[0]);
      } catch (error) {
        batchReadError = messageOf(error);
      }
    }
    const attributed =
      runs.length === 1 &&
      batchReadError === undefined &&
      rows.length > 0 &&
      rows.length >= (batches ?? 0) &&
      rows.length === total &&
      connectorIds.every((id) => modelKeyOf(id) === modelKeyOf(model));
    const record = {
      rows: rows.length,
      ...(batches === undefined ? {} : { batches }),
      attributed,
      ...(rows.length > 0 ? { connector_ids: connectorIds } : {}),
      ...(batchReadError === undefined ? {} : { read_error: batchReadError }),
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
        nodes: trace.nodes.map((node) => (node === runs[0] ? { ...node, usage } : node)),
      },
      record,
    };
  } catch (error) {
    return { trace, record: { rows: 0, attributed: false, read_error: messageOf(error) } };
  }
};
