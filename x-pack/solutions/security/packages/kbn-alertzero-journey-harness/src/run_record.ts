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
import { isComplete, type Completeness } from './space_runs';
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
   * The record's segments against every run of its space. An incomplete record is a partial
   * trace.
   */
  completeness?: Completeness;
  /**
   * The summed usage of runs whose calls cannot be told apart. Those segments stay
   * `unattributed`; the totals include the sum once instead of them.
   */
  sharedUsage?: { executionIds: string[]; usage: NonNullable<ChainNode['usage']> };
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
    no_model_call?: string;
    /** The run's model calls are counted on this run's segment, so this one costs 0. */
    counted_on?: string;
    /** The run's cost is part of `totals.shared_usage`, not of this segment. */
    shared_usage?: true;
  }>;
  quality: Record<string, unknown> & { verdict: JourneyVerdict };
  /**
   * `cost_usd` is `unattributed` as soon as one segment or the shared usage is, and for a partial
   * trace. A segment in the shared usage does not count as unattributed.
   */
  totals: {
    tokens: number;
    cost_usd: Cost;
    segments: number;
    unattributed_segments: number;
    shared_usage?: { segments: number; tokens: number; cost_usd: Cost };
  };
}

/**
 * The workflows whose run calls a model, in a step or in a Kibana route that a step posts to, so
 * a run of one without token usage is missing its usage, not free.
 */
const MODEL_CALLING_WORKFLOW_IDS: ReadonlySet<string> = new Set([
  'system-security-attack-discovery-batched-generation',
  'system-attack-discovery-generation',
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

/**
 * The cost of the usage at the run's prices. `inputTokens` counts every input token: cache reads
 * and writes are parts of it, not on top.
 */
export const usageCost = (
  usage: NonNullable<ChainNode['usage']>,
  price: RunRecordInput['pricePerMTokens']
): Cost => {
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

const segmentCost = (
  { workflowId, usage, noModelCall, countedOn }: ChainNode,
  price: RunRecordInput['pricePerMTokens']
): Cost => {
  if (countedOn) {
    return 0;
  }
  if (!usage || usage.inputTokens + usage.outputTokens === 0) {
    return !noModelCall && MODEL_CALLING_WORKFLOW_IDS.has(workflowId) ? 'unattributed' : 0;
  }
  return usageCost(usage, price);
};

/** Builds the record from the trace and the verdict. */
export const buildRunRecord = (
  trace: ChainTrace,
  verdict: JourneyVerdict,
  input: RunRecordInput
): RunRecord => {
  const shared = input.sharedUsage;
  const sharedIds = new Set(shared?.executionIds);
  const segments = trace.nodes.map((node) => {
    const { executionId, workflowId, status, noModelCall, countedOn } = node;
    // Tokens counted on another segment are not repeated here.
    const usage = countedOn ? undefined : node.usage;
    return {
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
      cost_usd: segmentCost(node, input.pricePerMTokens),
      ...(noModelCall ? { no_model_call: noModelCall } : {}),
      ...(countedOn ? { counted_on: countedOn } : {}),
      ...(sharedIds.has(executionId) ? { shared_usage: true as const } : {}),
    };
  });
  const sharedTotals = shared && {
    segments: segments.filter(({ shared_usage: isShared }) => isShared).length,
    tokens: shared.usage.totalTokens,
    cost_usd: usageCost(shared.usage, input.pricePerMTokens),
  };
  const own = segments.filter(({ shared_usage: isShared }) => !isShared);
  const costs = [
    ...own.map(({ cost_usd: cost }) => cost),
    ...(sharedTotals ? [sharedTotals.cost_usd] : []),
  ];
  const priced = costs.flatMap((cost) => (typeof cost === 'number' ? [cost] : []));
  const unattributed = own.filter(({ cost_usd: cost }) => cost === 'unattributed').length;
  return {
    run_id: randomUUID(),
    journey: input.journey,
    scenario_id: input.scenarioId,
    incident_id: input.incidentId,
    git_sha: input.gitSha,
    model_pins: input.modelPins,
    milestones: input.milestones,
    segments,
    quality: {
      ...input.quality,
      ...(input.completeness ? { completeness: input.completeness } : {}),
      verdict,
    },
    totals: {
      tokens: segments.reduce((sum, { tokens }) => sum + tokens.total, sharedTotals?.tokens ?? 0),
      cost_usd:
        input.partialTrace ||
        (input.completeness && !isComplete(input.completeness)) ||
        priced.length < costs.length
          ? 'unattributed'
          : priced.reduce((sum, cost) => sum + cost, 0),
      segments: segments.length,
      unattributed_segments: unattributed,
      ...(sharedTotals ? { shared_usage: sharedTotals } : {}),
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
