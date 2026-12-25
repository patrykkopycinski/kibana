/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  writeRunRecord,
  type Completeness,
  type ChainTrace,
  type RunRecordInput,
} from '@kbn/alertzero-journey-harness';

export interface JourneyTrace {
  /** Keeps the last readable trace of the chain. */
  keep: (trace: ChainTrace) => void;
  /** Wraps the callback of `withWorker`, so a teardown error does not replace the run's error. */
  guard: <W, T>(run: (worker: W) => Promise<T>) => (worker: W) => Promise<T>;
  /** Call once the journey's own record is written: a later failure needs no second one. */
  recorded: () => void;
}

export interface FailedRunRecord {
  /** Read when the run failed, so what the journey set until then is in the record. */
  input: () => RunRecordInput & { dir: string };
  /** Replaces the root's per-space workflow id, as the journey's own record does. */
  rootWorkflowId?: string;
  /** Compares the failed run's segments with every run of its space. */
  completeness?: (nodes: ChainTrace['nodes']) => Promise<Completeness>;
  log: { info: (message: string) => void; error: (message: string) => void };
}

/**
 * Runs a journey so that a paid run does not end without a record: when `journey` throws before
 * `recorded`, writes one from the last readable trace, failed and covering no workflow, and throws
 * the run's own error.
 */
export const recordingFailedRun = async (
  { input, rootWorkflowId, completeness, log }: FailedRunRecord,
  journey: (trace: JourneyTrace) => Promise<void>
): Promise<void> => {
  let last: ChainTrace | undefined;
  let runFailure: { error: unknown } | undefined;
  let written = false;
  try {
    await journey({
      keep: (trace) => {
        last = trace;
      },
      guard: (run) => async (worker) => {
        try {
          return await run(worker);
        } catch (error) {
          runFailure = { error };
          throw error;
        }
      },
      recorded: () => {
        written = true;
      },
    });
  } catch (thrown) {
    const error = runFailure ? runFailure.error : thrown;
    const laterError = thrown === error ? undefined : String(thrown);
    if (laterError) {
      log.error(`Teardown failed after the run had failed: ${laterError}`);
    }
    if (!written) {
      const rootExecutionId = last?.rootExecutionId ?? 'unread';
      const nodes = (last?.nodes ?? []).map((node) =>
        rootWorkflowId && node.executionId === rootExecutionId
          ? { ...node, workflowId: rootWorkflowId }
          : node
      );
      try {
        const { quality, ...rest } = input();
        const { file } = await writeRunRecord(
          { rootExecutionId, nodes },
          { workflows: {}, problems: [`the run failed: ${String(error)}`], passed: false },
          {
            ...rest,
            partialTrace: true,
            ...(completeness ? { completeness: await completeness(nodes) } : {}),
            quality: {
              ...quality,
              run_error: String(error),
              ...(laterError ? { teardown_error: laterError } : {}),
              trace: last ? 'last_readable' : 'never_read',
            },
          }
        );
        log.info(`Run record of the failed run: ${file}`);
      } catch (recordError) {
        log.error(`The record of the failed run was not written: ${String(recordError)}`);
      }
    }
    throw error;
  }
};
