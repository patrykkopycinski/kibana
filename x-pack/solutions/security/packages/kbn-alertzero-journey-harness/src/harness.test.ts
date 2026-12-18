/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { mkdtemp, readFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { SYSTEM_SECURITY_WORKER_IDS } from '@kbn/alertzero-common';
import type { ChainNode, ChainTrace } from './chain';
import { runsOf } from './chain';
import { buildRunRecord, writeRunRecord } from './run_record';
import { assertJourney } from './verdict';
import { ExecutionStatus } from '@kbn/workflows';
import { WORKER_SCHEDULE } from './worker';

const node = (workflowId: string, status: ChainNode['status'], totalTokens = 0): ChainNode => ({
  executionId: `${workflowId}-exec`,
  workflowId,
  status,
  usage: { inputTokens: totalTokens, outputTokens: 0, totalTokens },
});

const trace = (...nodes: ChainNode[]): ChainTrace => ({ rootExecutionId: 'root', nodes });

describe('assertJourney', () => {
  it('passes when reached ran to completion and skipped did not run', () => {
    const verdict = assertJourney(trace(node('a', ExecutionStatus.COMPLETED)), {
      reached: ['a'],
      skipped: ['b'],
    });
    expect(verdict).toEqual({
      workflows: { a: 'reached', b: 'skipped' },
      problems: [],
      passed: true,
    });
  });

  it('reports a missing workflow, an unexpected run and a run that did not complete', () => {
    const verdict = assertJourney(
      trace(node('b', ExecutionStatus.COMPLETED), node('c', ExecutionStatus.FAILED)),
      {
        reached: ['a', 'c'],
        skipped: ['b'],
      }
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.workflows).toEqual({ a: 'missing', c: 'missing', b: 'unexpected' });
    expect(verdict.problems).toHaveLength(3);
  });

  it('accepts only failed runs as failed_closed', () => {
    expect(
      assertJourney(trace(node('a', ExecutionStatus.FAILED)), { reached: [], failedClosed: ['a'] })
        .workflows.a
    ).toBe('failed_closed');
    expect(
      assertJourney(trace(node('a', ExecutionStatus.COMPLETED)), {
        reached: [],
        failedClosed: ['a'],
      }).passed
    ).toBe(false);
  });

  it('fails while a run is still open', () => {
    expect(assertJourney(trace(node('a', ExecutionStatus.RUNNING)), { reached: [] }).passed).toBe(
      false
    );
  });
});

describe('run record', () => {
  const verdict = assertJourney(trace(node('a', ExecutionStatus.COMPLETED, 100)), {
    reached: ['a'],
  });

  it('sums the segments and prices the tokens', () => {
    const record = buildRunRecord(
      trace(node('a', ExecutionStatus.COMPLETED, 100), node('b', ExecutionStatus.COMPLETED, 50)),
      verdict,
      {
        journey: 'j',
        scenarioId: 's',
        incidentId: 'i',
        gitSha: 'abc',
        modelPins: { model: 'scripted' },
        milestones: { seeded: '2026-01-01T00:00:00.000Z' },
        pricePerMTokens: { input: 1_000_000, output: 0 },
      }
    );
    expect(record.totals).toEqual({ tokens: 150, cost_usd: 150, segments: 2 });
    expect(record.segments[0].workflow_execution_id).toBe('a-exec');
    expect(record.quality.verdict).toBe(verdict);
  });

  it('writes the record to <dir>/<journey>-<run_id>.json', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'az-journey-'));
    const { record, file } = await writeRunRecord(
      trace(node('a', ExecutionStatus.COMPLETED)),
      verdict,
      {
        dir,
        journey: 'j',
        scenarioId: 's',
        incidentId: 'i',
        gitSha: 'abc',
        modelPins: {},
        milestones: {},
      }
    );
    expect(file).toBe(path.join(dir, `j-${record.run_id}.json`));
    expect(JSON.parse(await readFile(file, 'utf8')).run_id).toBe(record.run_id);
  });
});

describe('chain', () => {
  it('selects the runs of one workflow', () => {
    const t = trace(
      node('a', ExecutionStatus.COMPLETED),
      node('b', ExecutionStatus.COMPLETED),
      node('a', ExecutionStatus.FAILED)
    );
    expect(runsOf(t, 'a')).toHaveLength(2);
  });
});

describe('WORKER_SCHEDULE', () => {
  it('declares every worker, and no scheduleInterval for forensics and hunt', () => {
    expect(Object.keys(WORKER_SCHEDULE).sort()).toEqual([...SYSTEM_SECURITY_WORKER_IDS].sort());
    expect(WORKER_SCHEDULE['system-security-forensics-endpoint-analysis'].scheduleInterval).toBe(
      false
    );
    expect(WORKER_SCHEDULE['system-security-hunt-continuous-threat-hunt'].scheduleInterval).toBe(
      false
    );
    expect(WORKER_SCHEDULE['system-security-floor-alert-triage'].scheduleInterval).toBe(true);
  });
});
