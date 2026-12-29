/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/**
 * L3 eval for the AlertZero investigation summary workflow (`system-alertzero-investigation-summary`,
 * step `alertzero.investigation.summarize`). Each example creates an escalation with a few journal
 * comments, runs the workflow on it with the model under test routed through the
 * `alertzero_efficient` inference feature, and grades the `metadata.summary` it wrote against the
 * prompt's own rules (short, no structure, no pending language, entity names in backticks).
 * Run by `investigation_summary.playwright.config.ts`.
 */

import { ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID } from '@kbn/alertzero-common';
import { tags } from '@kbn/scout';
import { selectEvaluators, type EvaluationDataset, type Example } from '@kbn/evals';
import { evaluate } from '../src/evaluate';
import { overrideInferenceFeature } from '../src/inference_override';
import {
  SUMMARY_SCENARIOS,
  addNotes,
  createEscalation,
  deleteConversation,
  runInvestigationSummary,
  summaryFormatFollowed,
  summaryMentionsEntities,
  summaryWritten,
  type SummaryExpected,
} from '../src/investigation_summary';

interface SummaryExample extends Example {
  input: { scenarioId: string };
  output: SummaryExpected;
  metadata: { scenarioId: string };
}

evaluate.describe(
  'Alert Analysis Workflow — investigation summary',
  { tag: [...tags.serverless.security.complete, ...tags.serverless.security.ease] },
  () => {
    evaluate(
      'writes a summary that follows the prompt',
      async ({ executorClient, fetch, log, connector }) => {
        const restoreModel = await overrideInferenceFeature({
          fetch,
          featureId: ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID,
          endpointId: connector.id,
        });
        try {
          const examples: SummaryExample[] = SUMMARY_SCENARIOS.map(({ id, entities }) => ({
            id,
            input: { scenarioId: id },
            output: { entities },
            metadata: { scenarioId: id },
          }));
          await executorClient.runExperiment(
            {
              datasets: [
                {
                  name: 'security: alertzero-investigation-summary',
                  description:
                    'Runs the investigation summary workflow on escalations with a short journal.',
                  examples,
                } satisfies EvaluationDataset,
              ],
              task: async ({ metadata }) => {
                const { scenarioId } = metadata as { scenarioId: string };
                const scenario = SUMMARY_SCENARIOS.find(({ id }) => id === scenarioId);
                if (!scenario) {
                  throw new Error(`No summary scenario ${scenarioId}`);
                }
                const conversationId = await createEscalation(fetch, scenario);
                try {
                  await addNotes(fetch, conversationId, scenario);
                  return await runInvestigationSummary({ fetch, log, conversationId });
                } finally {
                  await deleteConversation(fetch, conversationId).catch((error) =>
                    log.warning(`Could not delete ${conversationId}: ${error}`)
                  );
                }
              },
            },
            selectEvaluators([summaryWritten, summaryFormatFollowed, summaryMentionsEntities])
          );
        } finally {
          await restoreModel();
        }
      }
    );
  }
);
