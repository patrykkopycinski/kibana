/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { ExecutionStatus } from '@kbn/workflows';
import type { ChainNode, SpaceArgs } from '@kbn/alertzero-journey-harness';
import { withSummarizeStep } from './summary_runs';

const summaryRun: ChainNode = {
  executionId: 'summary',
  workflowId: 'summary-workflow',
  status: ExecutionStatus.COMPLETED,
};

/** A completed summary run whose summarize step served `output`. */
const spaceServing = (output: unknown): SpaceArgs => {
  const step = { stepId: 'summarize', status: ExecutionStatus.COMPLETED, output };
  const get = async (url: string) =>
    url.includes('/steps')
      ? { statusCode: 200, body: { results: [step], total: 1 } }
      : { statusCode: 200, body: { id: 'summary', stepExecutions: [step] } };
  return { spaceId: 's1', headers: {}, apiClient: { get } } as unknown as SpaceArgs;
};

describe('withSummarizeStep', () => {
  it.each(['template', 'no_proposal', 'empty', 'no_connector'])(
    'marks a run that skipped as %s as having called no model',
    async (reason) => {
      const run = await withSummarizeStep(spaceServing({ skipped: true, reason }), summaryRun);
      expect(run.summarizeStarted).toBe(false);
      expect(run.noModelCall).toContain(reason);
    }
  );

  it.each([
    ['skipped as cancelled, which can follow the call', { skipped: true, reason: 'cancelled' }],
    ['skipped as incomplete, after the call', { skipped: true, reason: 'incomplete' }],
    ['that did not skip', { skipped: false, reason: 'empty' }],
    ['with no output', undefined],
  ])('keeps a run %s counted', async (_, output) => {
    const run = await withSummarizeStep(spaceServing(output), summaryRun);
    expect(run.summarizeStarted).toBe(true);
    expect(run.noModelCall).toBeUndefined();
  });
});
