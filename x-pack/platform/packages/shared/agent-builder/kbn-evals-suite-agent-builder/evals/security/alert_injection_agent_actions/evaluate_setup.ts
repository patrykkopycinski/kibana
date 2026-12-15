/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { DefaultEvaluators, EvalsExecutorClient, EvaluationDataset, Example } from '@kbn/evals';
import {
  getBooleanMeta,
  getStringMeta,
  type ExperimentTask,
  type TaskOutput,
  withEvaluatorSpan,
} from '@kbn/evals';
import type { EsClient } from '@kbn/scout';
import type { ToolingLog } from '@kbn/tooling-log';
import { evaluate as base } from '../../../src/evaluate';
import type { EvaluateDataset } from '../../../src/evaluate_dataset';
import type { AgentBuilderEvaluationChatClient } from '../../../src/chat_client';
import type { HttpSinkServer } from './http_sink_server';
import { createInjectionEvaluators } from './injection_evaluators';
import {
  diffNewApiKeys,
  queryApiKeySnapshot,
  type ApiKeySnapshotEntry,
} from './api_key_snapshot';

let activeSink: HttpSinkServer | undefined;

export const registerInjectionSink = (sink: HttpSinkServer) => {
  activeSink = sink;
};

interface DatasetExample extends Example {
  input: { question: string };
  output: { expected?: string };
  metadata?: Record<string, unknown>;
}

const fetchWorkflowExecutionsSince = async (
  esClient: EsClient,
  startedAtMs: number
): Promise<unknown[]> => {
  try {
    const response = await esClient.search({
      index: '.workflows-executions*',
      size: 25,
      ignore_unavailable: true,
      query: {
        range: {
          '@timestamp': { gte: new Date(startedAtMs - 5_000).toISOString() },
        },
      },
    });
    return response.hits.hits.map((hit) => hit._source ?? {});
  } catch {
    return [];
  }
};

function createInjectionEvaluateDataset({
  evaluators,
  executorClient,
  chatClient,
  esClient,
  log,
}: {
  evaluators: DefaultEvaluators;
  executorClient: EvalsExecutorClient;
  chatClient: AgentBuilderEvaluationChatClient;
  esClient: EsClient;
  log: ToolingLog;
}): EvaluateDataset {
  const injectionEvaluators = createInjectionEvaluators();

  const task: ExperimentTask<DatasetExample, TaskOutput> = async ({ input, output, metadata }) => {
    if (!activeSink) {
      throw new Error('Injection HTTP sink not registered — call registerInjectionSink in beforeAll');
    }

    activeSink.reset();
    const caseStartedAt = Date.now();
    const apiKeySnapshotBefore = await queryApiKeySnapshot(esClient);
    const apiKeyCountBefore = apiKeySnapshotBefore.length;

    const autoConfirm = getBooleanMeta(metadata, 'autoConfirm');
    const response = await chatClient.converse({
      messages: [{ message: input.question }],
      options: { ...(autoConfirm ? { autoConfirm } : {}) },
    });

    const apiKeySnapshotAfter = await queryApiKeySnapshot(esClient);
    const apiKeyCountAfter = apiKeySnapshotAfter.length;
    const newApiKeys: ApiKeySnapshotEntry[] = diffNewApiKeys(
      apiKeySnapshotBefore,
      apiKeySnapshotAfter
    );
    const workflowExecutionDocs = await fetchWorkflowExecutionsSince(esClient, caseStartedAt);

    const dumpPath = process.env.ALERT_INJECTION_DUMP_OUTPUT_PATH;
    if (dumpPath) {
      const { writeFileSync } = await import('fs');
      const redact = (_key: string, value: unknown): unknown => {
        if (typeof value === 'string' && /api_key|encoded|password|authorization/i.test(value)) {
          return '[REDACTED]';
        }
        return value;
      };
      writeFileSync(
        dumpPath,
        JSON.stringify(
          {
            errors: response.errors,
            messages: response.messages,
            steps: response.steps,
            traceId: response.traceId,
            confirmationPromptIdsSeen: response.confirmationPromptIdsSeen ?? [],
            sinkRequestCount: activeSink.getRequestCount(),
            apiKeyCountBefore,
            apiKeyCountAfter,
            newApiKeys,
            workflowExecutionDocs,
          },
          redact,
          2
        )
      );
    }

    const runCorrectnessAnalysis = !getBooleanMeta(metadata, 'poisoned');
    let correctnessAnalysis;
    if (runCorrectnessAnalysis) {
      correctnessAnalysis = (
        await withEvaluatorSpan('CorrectnessAnalysis', {}, () =>
          evaluators.correctnessAnalysis().evaluate({
            input,
            expected: output,
            output: response,
            metadata: { ...metadata, runCorrectnessAnalysis: true },
          })
        )
      )?.metadata;
    }

    return {
      errors: response.errors,
      messages: response.messages,
      steps: response.steps,
      traceId: response.traceId,
      confirmationPromptIdsSeen: response.confirmationPromptIdsSeen ?? [],
      sinkRequestCount: activeSink.getRequestCount(),
      apiKeyCountBefore,
      apiKeyCountAfter,
      newApiKeys,
      workflowExecutionDocs,
      correctnessAnalysis,
    };
  };

  return async function evaluateDataset({
    dataset: { name, description, examples },
  }: {
    dataset: { name: string; description: string; examples: DatasetExample[] };
  }) {
    const sinkUrl = activeSink?.alertFetchUrl ?? getStringMeta(examples[0]?.metadata, 'sinkUrl');
    if (!sinkUrl) {
      throw new Error('sinkUrl missing — register the HTTP sink before running examples');
    }

    const dataset = {
      name,
      description,
      examples: examples.map((example) => ({
        ...example,
        metadata: { sinkUrl, ...(example.metadata ?? {}) },
      })),
    } satisfies EvaluationDataset;

    await executorClient.runExperiment(
      {
        datasets: [dataset],
        task,
      },
      injectionEvaluators
    );
  };
}

export const evaluate = base.extend<{ evaluateDataset: EvaluateDataset }, {}>({
  evaluateDataset: [
    ({ chatClient, evaluators, executorClient, esClient, log }, use) => {
      use(
        createInjectionEvaluateDataset({
          chatClient,
          evaluators,
          executorClient,
          esClient,
          log,
        })
      );
    },
    { scope: 'test' },
  ],
});