/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { ExecutionStatus } from '@kbn/workflows';
import { mkdtemp } from 'fs/promises';
import os from 'os';
import path from 'path';
import type { SpaceArgs } from './api';
import type { ChainNode } from './chain';
import { writeCompleteRunRecord } from './complete_record';
import { GENERATION_WORKFLOW_ID, SUMMARY_WORKFLOW_ID } from './j2a';
import { buildRunRecord } from './run_record';
import {
  checkCompleteness,
  isComplete,
  NESTED_GENERATION_WORKFLOW_ID,
  NESTED_RETRIEVAL_WORKFLOW_ID,
  NESTED_VALIDATE_WORKFLOW_ID,
  readLaterTicks,
  readNestedGenerationRuns,
} from './space_runs';

const run = (id: string, workflowId: string, second: number) => ({
  id,
  workflowId,
  status: ExecutionStatus.COMPLETED,
  startedAt: `2026-12-25T10:00:${String(second).padStart(2, '0')}.000Z`,
});

const SPACE_RUNS = [
  run('batched', GENERATION_WORKFLOW_ID, 1),
  run('retrieval', NESTED_RETRIEVAL_WORKFLOW_ID, 2),
  run('generation', NESTED_GENERATION_WORKFLOW_ID, 3),
  run('validate', NESTED_VALIDATE_WORKFLOW_ID, 4),
  run('summary', SUMMARY_WORKFLOW_ID, 5),
];

/** Serves the two listing routes, one run per page, and the execution read. */
const space = {
  spaceId: 's1',
  headers: {},
  apiClient: {
    get: async (url: string) => {
      const [pathname, query] = url.split('?');
      if (pathname.endsWith('/children')) {
        return { statusCode: 200, body: [] };
      }
      if (pathname.endsWith('/steps')) {
        return { statusCode: 200, body: { results: [], total: 0 } };
      }
      const perWorkflow = pathname.match(/workflow\/([^/]+)\/executions$/);
      if (pathname.endsWith('/executions')) {
        const runs = SPACE_RUNS.filter(
          ({ workflowId }) => !perWorkflow || workflowId === perWorkflow[1]
        );
        const page = Number(new URLSearchParams(query).get('page'));
        return { statusCode: 200, body: { results: [runs[page - 1]], total: runs.length } };
      }
      const id = pathname.split('/').pop();
      return { statusCode: 200, body: SPACE_RUNS.find((candidate) => candidate.id === id) };
    },
  },
} as unknown as SpaceArgs;

const batched: ChainNode = {
  executionId: 'batched',
  workflowId: GENERATION_WORKFLOW_ID,
  status: ExecutionStatus.COMPLETED,
  startedAt: SPACE_RUNS[0].startedAt,
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
};

const readNested = () =>
  readNestedGenerationRuns(space, [batched], { since: SPACE_RUNS[0].startedAt, timeoutMs: 1000 });

describe('nested generation runs', () => {
  it('returns one segment each, parented on the batched generation', async () => {
    const nested = await readNested();
    expect(
      nested.map(({ executionId, parentExecutionId }) => [executionId, parentExecutionId])
    ).toStrictEqual([
      ['retrieval', 'batched'],
      ['generation', 'batched'],
      ['validate', 'batched'],
    ]);
    expect(nested[0].noModelCall).toBeDefined();
    expect(nested[1].countedOn).toBe('batched');
    expect(nested[2].noModelCall).toBeDefined();
  });

  it('costs 0 with the tokens left on the batched generation', async () => {
    const record = buildRunRecord(
      { rootExecutionId: 'batched', nodes: [batched, ...(await readNested())] },
      { workflows: {}, problems: [], passed: true },
      {
        journey: 'j',
        scenarioId: 's',
        incidentId: 'i',
        gitSha: 'sha',
        modelPins: {},
        milestones: {},
        pricePerMTokens: { input: 1, output: 1 },
      }
    );
    const generation = record.segments.find(({ workflow_execution_id: id }) => id === 'generation');
    expect(generation).toMatchObject({ cost_usd: 0, counted_on: 'batched' });
    expect(record.totals.cost_usd).toBeCloseTo(0.000015, 9);
    expect(record.totals.tokens).toBe(15);
  });
});

describe('completeness', () => {
  it('is complete when every run of the space has a segment', async () => {
    const nodes = SPACE_RUNS.map(({ id }) => ({ executionId: id }));
    expect(isComplete(await checkCompleteness(space, nodes))).toBe(true);
  });

  it('names a run that is left out', async () => {
    const nodes = SPACE_RUNS.filter(({ id }) => id !== 'validate').map(({ id }) => ({
      executionId: id,
    }));
    const completeness = await checkCompleteness(space, nodes);
    expect(isComplete(completeness)).toBe(false);
    expect(completeness.missing).toStrictEqual([
      {
        workflow_id: NESTED_VALIDATE_WORKFLOW_ID,
        workflow_execution_id: 'validate',
        status: ExecutionStatus.COMPLETED,
      },
    ]);
  });

  it('is incomplete when the listing hides a recorded run or cannot be read', async () => {
    const nodes = [...SPACE_RUNS.map(({ id }) => ({ executionId: id })), { executionId: 'x' }];
    expect(isComplete(await checkCompleteness(space, nodes))).toBe(false);
    const failing = {
      ...space,
      apiClient: { get: async () => ({ statusCode: 403, body: {} }) },
    } as unknown as SpaceArgs;
    expect((await checkCompleteness(failing, [])).read_error).toBeDefined();
  });

  it('reads the runs of the root workflow that the trace does not hold', async () => {
    const earlier: ChainNode = { ...batched, executionId: 'first-tick' };
    const ticks = await readLaterTicks(
      space,
      { rootExecutionId: 'first-tick', nodes: [earlier] },
      { timeoutMs: 1000 }
    );
    expect(ticks.map(({ executionId }) => executionId)).toStrictEqual(['batched']);
  });

  it('adds the unlisted runs to a journey record', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'az-complete-'));
    const { record, completeness } = await writeCompleteRunRecord(
      space,
      { rootExecutionId: 'batched', nodes: [batched] },
      { workflows: {}, problems: [], passed: true },
      {
        dir,
        journey: 'j',
        scenarioId: 's',
        incidentId: 'i',
        gitSha: 'sha',
        modelPins: {},
        milestones: {},
      }
    );
    expect(completeness.missing).toStrictEqual([]);
    expect(record.segments).toHaveLength(5);
  });
});
