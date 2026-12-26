/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { extractAgentConversationIds } from '@kbn/security-evals-workflow-traces';
import type { HttpHandler } from '@kbn/core/public';
import { ToolingLog } from '@kbn/tooling-log';
import type { WorkflowStepExecutionDto } from '@kbn/workflows';
import {
  readVerdict,
  readVerdicts,
  runAlertAnalysisBatch,
  runAlertAnalysisWorkflow,
} from './workflow_task';

const step = (overrides: Partial<WorkflowStepExecutionDto>): WorkflowStepExecutionDto =>
  ({
    stepId: 'runAgent_step',
    stepType: 'ai.agent',
    output: null,
    ...overrides,
  }) as WorkflowStepExecutionDto;

describe('alert-analysis conversation id extraction', () => {
  it('maps every agent step to a plain conversation id for the trace reader', () => {
    const steps = [
      step({ stepId: 'runAgent_step', output: null }),
      step({ stepId: 'runAgent_step', output: { conversation_id: 'conv-a' } }),
      step({ stepId: 'review_step', output: { conversation_id: 'conv-b' } }),
    ];

    const ids = extractAgentConversationIds(steps).map(({ conversationId }) => conversationId);

    expect(ids).toEqual(['conv-a', 'conv-b']);
  });

  it('returns no ids when the workflow produced no agent conversation', () => {
    expect(extractAgentConversationIds([step({ output: null })])).toEqual([]);
  });

  it('does not emit a duplicate id when a step is retried', () => {
    const steps = [
      step({ stepId: 'runAgent_step', output: { conversation_id: 'conv-a' } }),
      step({ stepId: 'runAgent_step', output: { conversation_id: 'conv-a' } }),
    ];

    expect(extractAgentConversationIds(steps)).toHaveLength(1);
  });
});

describe('readVerdict', () => {
  const alertId = 'aa-eval-tier1-malicious-file-uuid';

  it('matches the agent schema field `id`', () => {
    const steps = [
      step({ output: null }),
      step({
        output: {
          structured_output: {
            verdicts: [
              {
                id: alertId,
                classification: 'true_positive',
                confidence_score: 0.95,
                rationale: 'Gate A matched.',
              },
            ],
          },
        },
      }),
    ];

    expect(readVerdict(steps, alertId)?.classification).toBe('true_positive');
  });

  it('does not credit a legacy `alert_id` match (production pairs on `id` only)', () => {
    const steps = [
      step({
        output: {
          structured_output: {
            // Simulate a non-schema reply that only has alert_id — production apply_verdicts
            // would not pair this, so neither should the eval harness.
            verdicts: [
              {
                alert_id: alertId,
                classification: 'false_positive',
                confidence_score: 0.9,
              },
            ],
          },
        },
      }),
    ];

    expect(readVerdict(steps, alertId)).toBeUndefined();
  });

  it('returns undefined when no verdict matches the seeded alert id', () => {
    const steps = [
      step({
        output: {
          structured_output: {
            verdicts: [
              { id: 'other-alert', classification: 'true_positive', confidence_score: 0.9 },
            ],
          },
        },
      }),
    ];

    expect(readVerdict(steps, alertId)).toBeUndefined();
  });
});

describe('readVerdict for a prompt', () => {
  const alertId = 'aa-eval-tier1-malicious-file-uuid';
  const promptStep = (overrides: Partial<WorkflowStepExecutionDto>) =>
    step({ stepId: 'runPrompt_step', stepType: 'ai.prompt', ...overrides });

  it('reads the verdict from the prompt step content, where ai.prompt puts its reply', () => {
    const steps = [
      promptStep({ output: null }),
      promptStep({
        output: {
          content: {
            verdicts: [{ id: alertId, classification: 'false_positive', confidence_score: 0.8 }],
          },
        },
      }),
    ];

    expect(readVerdict(steps, alertId)?.classification).toBe('false_positive');
  });

  it('finds the prompt step by name when the record omits its type', () => {
    const steps = [
      promptStep({
        stepType: undefined,
        output: {
          content: {
            verdicts: [{ id: alertId, classification: 'true_positive', confidence_score: 0.9 }],
          },
        },
      }),
    ];

    expect(readVerdict(steps, alertId)?.classification).toBe('true_positive');
  });

  it('ignores a step that is neither the agent nor the prompt', () => {
    const steps = [
      step({
        stepId: 'other_step',
        stepType: 'data.set',
        output: {
          content: {
            verdicts: [{ id: alertId, classification: 'true_positive', confidence_score: 0.9 }],
          },
        },
      }),
    ];

    expect(readVerdict(steps, alertId)).toBeUndefined();
  });
});

describe('readVerdicts', () => {
  const filterStep = (batchVerdicts: Array<Record<string, string>>) =>
    step({
      stepId: 'filter_verdicts_to_batch',
      stepType: 'data.set',
      output: { batch_verdicts: batchVerdicts },
    });

  it('grades the verdicts the batch filter accepted, not a classification reply that also echoed a foreign id', () => {
    const steps = [
      // Batch 1's reply echoes b2 (another batch's alert); the filter drops it.
      step({
        output: {
          structured_output: {
            verdicts: [
              { id: 'a1', classification: 'false_positive' },
              { id: 'b2', classification: 'true_positive' },
            ],
          },
        },
      }),
      filterStep([{ id: 'a1', classification: 'false_positive' }]),
      // Batch 2 returned nothing for b2.
      step({ output: { structured_output: { verdicts: [] } } }),
      filterStep([]),
    ];

    expect([...readVerdicts(steps).keys()]).toEqual(['a1']);
  });

  it('collects the accepted verdicts of every batch', () => {
    const steps = [
      filterStep([{ id: 'a1', classification: 'false_positive' }]),
      filterStep([{ id: 'b2', classification: 'true_positive' }]),
    ];

    expect([...readVerdicts(steps).keys()]).toEqual(['a1', 'b2']);
  });
});

describe('token counts of a workflow run', () => {
  const usage = { inputTokens: 3258, outputTokens: 559, cachedTokens: 0, totalTokens: 3817 };
  const log = new ToolingLog();

  const fetchRun = (stepType: string, runUsage?: typeof usage) =>
    jest
      .fn()
      .mockResolvedValueOnce({ workflowExecutionId: 'run-1' })
      .mockResolvedValue({
        status: 'completed',
        usage: runUsage,
        stepExecutions: [
          {
            stepId: 'classify',
            stepType,
            status: 'completed',
            scopeStack: [],
            output: null,
            usage: runUsage,
          },
        ],
      }) as unknown as HttpHandler;

  const run = (classificationMethod: 'agent' | 'prompt', fetch: HttpHandler) =>
    runAlertAnalysisWorkflow({
      fetch,
      log,
      alertId: 'a',
      alertIndex: 'alerts',
      classificationMethod,
    });

  it.each([
    ['agent', 'ai.agent'],
    ['prompt', 'ai.prompt'],
  ] as const)('come from the engine usage with the %s method', async (method, stepType) => {
    const { tokens } = await run(method, fetchRun(stepType, usage));

    expect(tokens).toMatchObject({ inputTokens: 3258, outputTokens: 559, cachedTokens: null });
  });

  it('are null for a run without usage', async () => {
    const { tokens } = await run('prompt', fetchRun('ai.prompt'));

    expect(tokens).toMatchObject({ inputTokens: null, outputTokens: null, cachedTokens: null });
  });

  it('come with the batch result', async () => {
    const { tokens } = await runAlertAnalysisBatch({
      fetch: fetchRun('ai.prompt', usage),
      log,
      alertIds: ['a'],
      alertIndex: 'alerts',
    });

    expect(tokens).toMatchObject({ inputTokens: 3258, outputTokens: 559 });
  });
});
