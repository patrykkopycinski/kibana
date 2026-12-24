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
  /** Cost of a token, in USD per million tokens. Absent: the cost is recorded as 0. */
  pricePerMTokens?: { input: number; output: number };
}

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
    tokens: { input: number; output: number; cached: number; total: number };
    cost_usd: number;
  }>;
  quality: Record<string, unknown> & { verdict: JourneyVerdict };
  totals: { tokens: number; cost_usd: number; segments: number };
}

/** Builds the record from the trace and the verdict. */
export const buildRunRecord = (
  trace: ChainTrace,
  verdict: JourneyVerdict,
  input: RunRecordInput
): RunRecord => {
  const segments = trace.nodes.map(({ executionId, workflowId, usage, status }) => {
    const tokens = {
      input: usage?.inputTokens ?? 0,
      output: usage?.outputTokens ?? 0,
      cached: usage?.cachedTokens ?? 0,
      total: usage?.totalTokens ?? 0,
    };
    const price = input.pricePerMTokens;
    const cost = price
      ? (tokens.input * price.input + tokens.output * price.output) / 1_000_000
      : 0;
    return {
      workflow_execution_id: executionId,
      workflow_id: workflowId,
      status,
      tokens,
      cost_usd: cost,
    };
  });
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
      cost_usd: segments.reduce((sum, { cost_usd: cost }) => sum + cost, 0),
      segments: segments.length,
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
