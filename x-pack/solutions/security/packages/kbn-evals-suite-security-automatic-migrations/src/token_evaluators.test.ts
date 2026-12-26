/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { DefaultEvaluators, EvalsExecutorClient } from '@kbn/evals';
import { ToolingLog } from '@kbn/tooling-log';
import { createEvaluateDataset } from './dashboards/evaluate_dataset';
import type { DashboardMigrationClient } from './dashboards/migration_client';
import { createRuleEvaluateDataset } from './rules/evaluate_dataset';
import type { RuleMigrationClient } from './rules/migration_client';

const SHARED = ['Input Tokens', 'Output Tokens', 'Cached Tokens', 'Estimated Cost (USD)'];

const evaluators = {
  traceBasedEvaluators: Object.fromEntries(
    ['inputTokens', 'outputTokens', 'cachedTokens', 'estimatedCost'].map((key, index) => [
      key,
      { name: SHARED[index], kind: 'CODE', evaluate: jest.fn() },
    ])
  ),
  criteria: () => ({ name: 'criteria', kind: 'LLM', evaluate: jest.fn() }),
} as unknown as DefaultEvaluators;

const namesPassedTo = (runExperiment: jest.Mock): string[] =>
  (runExperiment.mock.calls[0][1] as Array<{ name: string }>).map(({ name }) => name);

describe('migration token scores', () => {
  const log = new ToolingLog();
  const dataset = { name: 'd', description: 'd', examples: [] };

  it('are scored for dashboards', async () => {
    const runExperiment = jest.fn();
    await createEvaluateDataset({
      evaluators,
      executorClient: { runExperiment } as unknown as EvalsExecutorClient,
      migrationClient: {} as DashboardMigrationClient,
      log,
      connectorId: 'c',
    })({ dataset });

    expect(namesPassedTo(runExperiment)).toEqual(expect.arrayContaining(SHARED));
  });

  it.each(['splunk', 'qradar'] as const)('are scored for %s rules', async (vendor) => {
    const runExperiment = jest.fn();
    await createRuleEvaluateDataset({
      evaluators,
      executorClient: { runExperiment } as unknown as EvalsExecutorClient,
      ruleMigrationClient: {} as RuleMigrationClient,
      log,
      connectorId: 'c',
    })({ dataset, vendor });

    expect(namesPassedTo(runExperiment)).toEqual(expect.arrayContaining(SHARED));
  });
});
