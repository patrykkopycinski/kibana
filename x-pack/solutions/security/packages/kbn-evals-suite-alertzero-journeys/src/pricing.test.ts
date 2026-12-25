/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { buildRunRecord, type ChainTrace } from '@kbn/alertzero-journey-harness';
import { resolvePricing } from './pricing';

const trace: ChainTrace = {
  rootExecutionId: 'root',
  nodes: [
    {
      executionId: 'root',
      workflowId: 'system-security-floor-alert-analysis',
      status: 'completed' as ChainTrace['nodes'][number]['status'],
      usage: { inputTokens: 3258, outputTokens: 559, cachedTokens: 0, totalTokens: 3817 },
    },
  ],
};

const costOf = (modelId: string) =>
  buildRunRecord(
    trace,
    { passed: true, problems: [] } as unknown as Parameters<typeof buildRunRecord>[1],
    {
      journey: 'j1_triage',
      scenarioId: 's',
      incidentId: 'i',
      gitSha: 'abc',
      modelPins: {},
      milestones: {},
      pricePerMTokens: resolvePricing(modelId).pricePerMTokens,
    }
  ).segments[0].cost_usd;

describe('resolvePricing', () => {
  it('prices the tokens of the first live J1 run', () => {
    expect(costOf('.openai-gpt-6-sol-chat_completion')).toBeCloseTo(0.0176, 10);
  });

  it('leaves an unknown model unattributed, never 0', () => {
    expect(costOf('.some-model-chat_completion')).toBe('unattributed');
    expect(resolvePricing('.some-model-chat_completion').record.prices).toBeNull();
  });

  it('records the prices and the price table version', () => {
    expect(resolvePricing('eis-openai-gpt-6-sol').record).toMatchObject({
      model: 'openai-gpt-6-sol',
      price_table_version: expect.stringMatching(/^[0-9a-f]{14}$/),
      prices: { input: 3, output: 14, cached: 0.3, cacheWrite: 3.75, maxInputTokens: 272000 },
    });
  });
});
