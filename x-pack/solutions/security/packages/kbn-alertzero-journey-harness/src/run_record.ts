/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { randomUUID } from 'crypto';
import { mkdir, writeFile } from 'fs/promises';
import path from 'path';
import type { ChainNode, ChainTrace } from './chain';
import type { JourneyVerdict } from './verdict';

export interface RunRecordInput {
  journey: string;
  scenarioId: string;
  incidentId: string;
  gitSha: string;
  modelPins: Record<string, string>;
  /** Milestone name to the time it was reached, as an ISO string. */
  milestones: Record<string, string>;
  quality?: Record<string, unknown>;
  /** The trace may miss runs or usage, as after a failed run: the total cost is `unattributed`. */
  partialTrace?: boolean;
  /**
   * USD per million tokens. A segment that called a model is recorded as `unattributed` without
   * it, without the price of the cache reads or writes it made, or above `maxInputTokens`.
   */
  pricePerMTokens?: {
    input: number;
    output: number;
    cached?: number;
    cacheWrite?: number;
    /** The largest input these prices hold for. A segment above it cannot be priced. */
    maxInputTokens?: number;
  };
}

/** A cost in USD, or `unattributed` for a model call that cannot be priced: never 0. */
export type Cost = number | 'unattributed';

/** The run record of the design: one per journey run, whether it passed or not. */
export interface RunRecord {
  run_id: string;
  journey: string;
  scenario_id: string;
  incident_id: string;
  git_sha: string;
  model_pins: Record<string, string>;
  milestones: Record<string, string>;
  segments: Array<{
    workflow_execution_id: string;
    workflow_id: string;
    /** How the run ended, so the record alone is the workflow id → execution id → status table. */
    status: ChainNode['status'];
    tokens: {
      input: number;
      output: number;
      cached: number;
      cache_write?: number;
      total: number;
    };
    cost_usd: Cost;
  }>;
  quality: Record<string, unknown> & { verdict: JourneyVerdict };
  /** `cost_usd` is `unattributed` as soon as one segment is, and for a partial trace. */
  totals: { tokens: number; cost_usd: Cost; segments: number; unattributed_segments: number };
}

/**
 * The workflows whose run calls a model, in a step or in a Kibana route that a step posts to, so
 * a run of one without token usage is missing its usage, not free.
 */
const MODEL_CALLING_WORKFLOW_IDS: ReadonlySet<string> = new Set([
  'system-security-attack-discovery-batched-generation',
  'system-security-attack-discovery-fp-tp-analysis',
  'system-security-coverage-review',
  'system-security-floor-alert-analysis',
  'system-security-forensics-run-endpoint-analysis',
  // No model step: the hunt_coordinator route it posts to makes the calls.
  'system-security-hunt-execute',
  'system-security-rule-creation',
  'system-security-rule-tuning-review',
  'system-alertzero-investigation-summary',
]);

/** `inputTokens` counts every input token: cache reads and writes are parts of it, not on top. */
const segmentCost = (
  workflowId: string,
  usage: ChainNode['usage'],
  price: RunRecordInput['pricePerMTokens']
): Cost => {
  if (!usage || usage.inputTokens + usage.outputTokens === 0) {
    return MODEL_CALLING_WORKFLOW_IDS.has(workflowId) ? 'unattributed' : 0;
  }
  const cached = usage.cachedTokens ?? 0;
  const written = usage.cacheWriteTokens ?? 0;
  if (
    !price ||
    (cached > 0 && price.cached === undefined) ||
    (written > 0 && price.cacheWrite === undefined) ||
    cached + written > usage.inputTokens ||
    usage.inputTokens > (price.maxInputTokens ?? Infinity)
  ) {
    return 'unattributed';
  }
  return (
    ((usage.inputTokens - cached - written) * price.input +
      cached * (price.cached ?? 0) +
      written * (price.cacheWrite ?? 0) +
      usage.outputTokens * price.output) /
    1_000_000
  );
};

/** Builds the record from the trace and the verdict. */
export const buildRunRecord = (
  trace: ChainTrace,
  verdict: JourneyVerdict,
  input: RunRecordInput
): RunRecord => {
  const segments = trace.nodes.map(({ executionId, workflowId, usage, status }) => ({
    workflow_execution_id: executionId,
    workflow_id: workflowId,
    status,
    tokens: {
      input: usage?.inputTokens ?? 0,
      output: usage?.outputTokens ?? 0,
      cached: usage?.cachedTokens ?? 0,
      ...(usage?.cacheWriteTokens === undefined ? {} : { cache_write: usage.cacheWriteTokens }),
      total: usage?.totalTokens ?? 0,
    },
    cost_usd: segmentCost(workflowId, usage, input.pricePerMTokens),
  }));
  const priced = segments.flatMap(({ cost_usd: cost }) => (typeof cost === 'number' ? [cost] : []));
  const unattributed = segments.length - priced.length;
  return {
    run_id: randomUUID(),
    journey: input.journey,
    scenario_id: input.scenarioId,
    incident_id: input.incidentId,
    git_sha: input.gitSha,
    model_pins: input.modelPins,
    milestones: input.milestones,
    segments,
    quality: { ...input.quality, verdict },
    totals: {
      tokens: segments.reduce((sum, { tokens }) => sum + tokens.total, 0),
      cost_usd:
        input.partialTrace || unattributed > 0
          ? 'unattributed'
          : priced.reduce((sum, cost) => sum + cost, 0),
      segments: segments.length,
      unattributed_segments: unattributed,
    },
  };
};

/** Writes `<dir>/<journey>-<run_id>.json` and returns the record. */
export const writeRunRecord = async (
  trace: ChainTrace,
  verdict: JourneyVerdict,
  input: RunRecordInput & { dir: string }
): Promise<{ record: RunRecord; file: string }> => {
  const record = buildRunRecord(trace, verdict, input);
  await mkdir(input.dir, { recursive: true });
  const file = path.join(input.dir, `${record.journey}-${record.run_id}.json`);
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`);
  return { record, file };
};
