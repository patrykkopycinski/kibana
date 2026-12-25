/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  ExecutionStatus,
  type WorkflowExecutionDto,
  type WorkflowStepExecutionDto,
} from '@kbn/workflows';
import { createTokenScoreEvaluators, readWorkflowTokenUsage } from './token_scores';

const usage = { inputTokens: 3258, outputTokens: 559, cachedTokens: 0, totalTokens: 3817 };

const step = (overrides: Partial<WorkflowStepExecutionDto> = {}) =>
  ({
    stepId: 'classify',
    stepType: 'ai.prompt',
    status: ExecutionStatus.COMPLETED,
    scopeStack: [],
    ...overrides,
  } as WorkflowStepExecutionDto);

const execution = (overrides: Partial<WorkflowExecutionDto> = {}) =>
  ({
    status: ExecutionStatus.COMPLETED,
    stepExecutions: [step({ usage })],
    ...overrides,
  } as WorkflowExecutionDto);

describe('readWorkflowTokenUsage', () => {
  it.each(['ai.prompt', 'ai.agent'])('reads the usage of a %s run', (stepType) => {
    const run = execution({ usage, stepExecutions: [step({ stepType, usage })] });

    expect(readWorkflowTokenUsage(run)).toEqual({
      inputTokens: 3258,
      outputTokens: 559,
      cachedTokens: null,
      cachedReason: 'no cache reads were reported',
    });
  });

  it('keeps reported cache reads', () => {
    const run = execution({ usage: { ...usage, cachedTokens: 1024 } });

    expect(readWorkflowTokenUsage(run).cachedTokens).toBe(1024);
  });

  it('gives no counts for a run without usage', () => {
    expect(readWorkflowTokenUsage(execution({ stepExecutions: [step()] }))).toEqual({
      inputTokens: null,
      outputTokens: null,
      cachedTokens: null,
      reason: 'the workflow execution stored no token usage',
    });
  });

  it('gives no counts for an unfinished run', () => {
    const run = execution({ status: ExecutionStatus.RUNNING, usage });

    expect(readWorkflowTokenUsage(run).inputTokens).toBeNull();
  });

  it('gives no counts when a model step failed', () => {
    const run = execution({
      usage,
      stepExecutions: [step({ usage }), step({ stepId: 'b', status: ExecutionStatus.FAILED })],
    });

    expect(readWorkflowTokenUsage(run).reason).toContain('model step b failed');
  });

  it('gives no counts when one model step reported none', () => {
    const run = execution({
      usage,
      stepExecutions: [step({ usage }), step({ stepId: 'b' })],
    });

    expect(readWorkflowTokenUsage(run).reason).toContain('model step b reported no token usage');
  });

  it('accepts a second record of a step without usage', () => {
    const run = execution({ usage, stepExecutions: [step(), step({ usage })] });

    expect(readWorkflowTokenUsage(run).inputTokens).toBe(3258);
  });

  it('does not take a conversation step for a model step', () => {
    const run = execution({
      usage,
      stepExecutions: [
        step({ usage }),
        step({ stepId: 'note', stepType: 'ai.conversation.add_user_message' }),
      ],
    });

    expect(readWorkflowTokenUsage(run).inputTokens).toBe(3258);
  });
});

describe('createTokenScoreEvaluators', () => {
  const measured = { inputTokens: 1, outputTokens: 2, cachedTokens: null, cachedReason: 'none' };

  it('uses the names and directions of the shared trace evaluators', () => {
    const evaluators = createTokenScoreEvaluators(() => measured);

    expect(evaluators.map(({ name, direction, kind }) => [name, direction, kind])).toEqual([
      ['Input Tokens', 'minimize', 'CODE'],
      ['Output Tokens', 'minimize', 'CODE'],
      ['Cached Tokens', 'neutral', 'CODE'],
    ]);
  });

  it('scores a missing count null with its reason, and measures each task once', async () => {
    const measure = jest.fn(async () => measured);
    const output = {};
    const results = [];
    for (const evaluator of createTokenScoreEvaluators(measure)) {
      results.push(await evaluator.evaluate({ output }));
    }

    expect(results).toEqual([
      { score: 1 },
      { score: 2 },
      { score: null, label: 'unavailable', explanation: 'none' },
    ]);
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it('reports a task that produced no output as unavailable', async () => {
    const [input] = createTokenScoreEvaluators(() => measured);

    await expect(input.evaluate({ output: undefined as unknown as object })).resolves.toEqual({
      score: null,
      label: 'unavailable',
      explanation: 'the task failed',
    });
  });
});
