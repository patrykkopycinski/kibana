/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { HttpHandler } from '@kbn/core/public';
import { ToolingLog } from '@kbn/tooling-log';
import {
  findSummaryViolations,
  runInvestigationSummary,
  summaryFormatFollowed,
  summaryMentionsEntities,
  summaryWritten,
} from './investigation_summary';

describe('findSummaryViolations', () => {
  const entities = ['web-01', 'jdoe'];

  it('accepts a summary that follows the prompt', () => {
    expect(
      findSummaryViolations('Triage found ransomware on `web-01` run by `jdoe`.', entities)
    ).toEqual([]);
  });

  it('flags an empty summary', () => {
    expect(findSummaryViolations('  ', entities)).toEqual(['summary is empty']);
  });

  it('flags a bare entity name', () => {
    expect(findSummaryViolations('Ransomware ran on web-01.', entities)).toEqual([
      'web-01 is not wrapped in backticks',
    ]);
  });

  it('flags an entity that is wrapped once and bare elsewhere', () => {
    expect(findSummaryViolations('`web-01` was hit. Later web-01 was isolated.', entities)).toEqual(
      ['web-01 is not wrapped in backticks']
    );
  });

  it('flags pending language, lists and headings', () => {
    const violations = findSummaryViolations('# Title\n- the proposal is pending', []);
    expect(violations).toEqual([
      'uses a heading, list, table or code fence',
      'says something is pending, awaiting or waiting',
    ]);
  });

  it('flags a summary over 120 words', () => {
    expect(findSummaryViolations(Array(121).fill('word').join(' '), [])).toEqual([
      '121 words, the limit is 120',
    ]);
  });
});

describe('evaluators', () => {
  const grade = (summary?: string) => {
    const params = {
      input: {},
      output: { summary, executionStatus: summary ? 'completed' : 'failed' },
      expected: { entities: ['web-01'] },
      metadata: {},
    };
    return Promise.all(
      [summaryWritten, summaryFormatFollowed, summaryMentionsEntities].map(
        async ({ evaluate }) => (await evaluate(params)).score
      )
    );
  };

  it('counts a missing summary once', async () => {
    expect(await grade()).toEqual([0, null, null]);
  });

  it('grades a written summary on every metric', async () => {
    expect(await grade('Triage isolated `web-01`.')).toEqual([1, 1, 1]);
    expect(await grade('Triage found nothing.')).toEqual([1, 1, 0]);
  });
});

describe('runInvestigationSummary', () => {
  const fetchWithStatus = (status: string) =>
    jest.fn(async (path: string) => {
      if (path.endsWith('/run')) return { workflowExecutionId: 'exec-1' };
      if (path.startsWith('/api/workflows/executions/')) return { status, stepExecutions: [] };
      return { metadata: { summary: 'A summary.' } };
    }) as unknown as HttpHandler;

  const run = (status: string) =>
    runInvestigationSummary({
      fetch: fetchWithStatus(status),
      log: new ToolingLog(),
      conversationId: 'conv-1',
      maxWaitMs: 20,
      pollIntervalMs: 5,
    });

  it('throws when the execution does not finish in time', async () => {
    await expect(run('running')).rejects.toThrow(
      'exec-1 did not finish in 20 ms (status: running)'
    );
  });

  it('returns a failed execution instead of throwing', async () => {
    await expect(run('failed')).resolves.toMatchObject({ executionStatus: 'failed' });
  });
});
