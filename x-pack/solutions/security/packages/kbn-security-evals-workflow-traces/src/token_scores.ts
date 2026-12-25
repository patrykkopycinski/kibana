/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  TerminalExecutionStatuses,
  type WorkflowExecutionDto,
  type WorkflowStepExecutionDto,
} from '@kbn/workflows';

/** Token counts of one eval task. `null` means unknown, never zero. */
export interface TokenMeasurement {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  /** Why the counts are `null`. */
  reason?: string;
  /** Why only the cached count is `null`. */
  cachedReason?: string;
}

export const unmeasuredTokens = (reason: string): TokenMeasurement => ({
  inputTokens: null,
  outputTokens: null,
  cachedTokens: null,
  reason,
});

const SCORES = [
  { name: 'Input Tokens', direction: 'minimize', field: 'inputTokens' },
  { name: 'Output Tokens', direction: 'minimize', field: 'outputTokens' },
  { name: 'Cached Tokens', direction: 'neutral', field: 'cachedTokens' },
] as const;

/**
 * Builds the three token scores, under the names and directions of the shared trace evaluators.
 * They report only: keep them out of any code that gates a run on CODE scores.
 */
export const createTokenScoreEvaluators = <TOutput extends object>(
  measure: (output: TOutput) => TokenMeasurement | Promise<TokenMeasurement>
) => {
  // The three scores of one task share one measurement, which may be a slow trace query.
  const measured = new WeakMap<TOutput, Promise<TokenMeasurement>>();
  const measureOnce = (output: TOutput) => {
    const pending = measured.get(output) ?? Promise.resolve(measure(output));
    measured.set(output, pending);
    return pending;
  };

  return SCORES.map(({ name, direction, field }) => ({
    name,
    direction,
    kind: 'CODE' as const,
    evaluate: async ({ output }: { output: TOutput }) => {
      const measurement = output ? await measureOnce(output) : unmeasuredTokens('the task failed');
      const score = measurement[field];
      if (score !== null) return { score };
      return {
        score,
        label: 'unavailable',
        explanation:
          (field === 'cachedTokens' ? measurement.cachedReason : undefined) ?? measurement.reason,
      };
    },
  }));
};

// `ai.conversation.*` steps share the prefix but call no model.
const MODEL_STEP_TYPES = ['ai.agent', 'ai.prompt', 'ai.classify', 'ai.summarize'];

const isModelStep = ({ stepType }: WorkflowStepExecutionDto) =>
  stepType !== undefined && MODEL_STEP_TYPES.includes(stepType);

/**
 * Reads the token counts the workflow engine stored for an execution. Child executions are not
 * included: use it only for workflows that start none.
 */
export const readWorkflowTokenUsage = ({
  status,
  usage,
  stepExecutions,
}: WorkflowExecutionDto): TokenMeasurement => {
  if (!TerminalExecutionStatuses.includes(status)) {
    return unmeasuredTokens(`the workflow execution did not finish (status: ${status})`);
  }
  if (!usage || !usage.inputTokens) {
    return unmeasuredTokens('the workflow execution stored no token usage');
  }

  // A step has several records (e.g. one for entering it); one of them carries its usage.
  const reported = new Map<string, { stepId: string; hasUsage: boolean }>();
  for (const step of stepExecutions.filter(isModelStep)) {
    if (step.status === 'failed') {
      return unmeasuredTokens(
        `model step ${step.stepId} failed, so its calls may be missing from the sum`
      );
    }
    if (step.status !== 'skipped') {
      const key = `${step.stepId} ${JSON.stringify(step.scopeStack)}`;
      const hasUsage = Boolean(reported.get(key)?.hasUsage || step.usage?.inputTokens);
      reported.set(key, { stepId: step.stepId, hasUsage });
    }
  }
  const silent = [...reported.values()].find(({ hasUsage }) => !hasUsage);
  if (silent) {
    return unmeasuredTokens(
      `model step ${silent.stepId} reported no token usage, so the sum is incomplete`
    );
  }

  const counts = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
  // The AI steps write 0 when the provider reports no cache reads at all.
  return usage.cachedTokens
    ? { ...counts, cachedTokens: usage.cachedTokens }
    : { ...counts, cachedTokens: null, cachedReason: 'no cache reads were reported' };
};
