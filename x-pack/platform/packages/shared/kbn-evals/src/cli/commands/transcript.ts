/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import Fs from 'fs';
import { createFlagError } from '@kbn/dev-cli-errors';
import type { Command } from '@kbn/dev-cli-runner';
import pLimit from 'p-limit';
import { summarizeTraceSpans } from '@kbn/evals-common';
import type { TraceSummary } from '@kbn/evals-common';
import { getStatusCode, isRetryable } from '../../utils/retry_utils';
import { getSpaceIdsFromEnv } from '../../utils/space_ids';
import { createEvalsClientFromEnv, createStderrLog, readSpaceIdsFlag } from '../run_helpers';
import type {
  StoredExampleDetails,
  TranscriptExperiment,
  TranscriptHydration,
} from '../../utils/reporting/transcript_report';
import {
  buildTranscriptReport,
  collectRepetitionRefs,
  collectScoredExamples,
  DEFAULT_SORT_EVALUATOR,
  exampleDetailsFilters,
  expectedOutputsByExample,
  filterToOverlappingExamples,
  renderTranscriptHtml,
  renderTranscriptMarkdown,
  repetitionKey,
} from '../../utils/reporting/transcript_report';

const FETCH_CONCURRENCY = 4;
const RETRY_DELAY_MS = 1000;
/** The longest a retry waits when the server asked for more: a read must not stall the phase. */
const MAX_RETRY_AFTER_MS = 5000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * HTTP status of a failed request, read from the same properties as the retry helper and the evals
 * client (`status`, `statusCode`, `response.status`, `meta.status`), so the command classifies a
 * 404 where the client looks for one. `undefined` when no response arrived. A rejection that is not
 * an Error has no status whatever it carries: nothing can vouch for where that number came from.
 */
const failureStatus = (reason: unknown): number | undefined =>
  reason instanceof Error ? getStatusCode(reason) : undefined;

/**
 * What a failed request said, as one line: an Error by its message, anything else by its JSON
 * where that is possible, so a rejected object is named rather than rendered as "[object Object]".
 */
const failureMessage = (reason: unknown): string => {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === 'object' && reason !== null) {
    try {
      return JSON.stringify(reason) ?? String(reason);
    } catch {
      return String(reason);
    }
  }
  return String(reason);
};

/** How a failed request's status is named in a message: the number, or that there was none. */
const describeStatus = (reason: unknown): string => {
  const status = failureStatus(reason);
  return status === undefined ? 'no HTTP status' : `HTTP ${status}`;
};

/**
 * The status (when there is one) followed by the message, for a warning that names what was read
 * (`Could not read stored output … (first failure: 404 Not Found)`) but not the status itself.
 * A fatal message names the status in its own words, so it uses `describeStatus` and
 * `failureMessage` separately and never this helper.
 */
const describeDegradedFailure = (reason: unknown): string => {
  const status = failureStatus(reason);
  return status ? `${status} ${failureMessage(reason)}` : failureMessage(reason);
};

/**
 * Whether a failed read ends the command or degrades the report. An unauthenticated or forbidden
 * request, a server error, a rate limit that is still in force after the one retry, or a failure
 * with no status at all (refused connection, timeout, a response that failed validation, or a
 * rejection that is not even an Error) would otherwise yield a complete report of "unavailable"
 * cells with exit code 0.
 *
 * Only a 404 on a read that the report is made of (a stored output or a trace) degrades it: a 404
 * says that this one thing does not exist. Any other client error (a 400, a 422) rejects the
 * request itself, so it rejects every repetition the same way, and degrading it would write the
 * report the fatal path exists to prevent.
 *
 * A dataset read only supplies the expected answers, so a client error on it degrades the report:
 * the answers are still the ones that were read, and the report says in a warning of its own which
 * dataset's expected answers it omits, so the file never shows an expected column missing them
 * without a reason.
 */
const failureClass = (reason: unknown, read: 'report' | 'dataset'): 'fallback' | 'fatal' => {
  const status = failureStatus(reason);
  if (status === undefined || status === 401 || status === 403 || status === 429) {
    return 'fatal';
  }
  if (status >= 500) return 'fatal';
  return read === 'dataset' || status === 404 ? 'fallback' : 'fatal';
};

/** The error thrown for a fatal read: what step failed, which request, and how many. */
class FatalReadError extends Error {
  constructor(
    step: string,
    first: { reason: unknown; subject: string },
    failed: number,
    total: number
  ) {
    super(
      `Could not read ${step} ${first.subject} (${describeStatus(first.reason)}: ${failureMessage(
        first.reason
      )}). ` + `${failed} of ${total} ${step} read(s) failed; no report was written.`
    );
    this.name = 'FatalReadError';
  }
}

/** Throws when any settled result is a fatal failure; names the first one in request order. */
const throwIfFatal = <T>(
  step: string,
  items: T[],
  results: Array<PromiseSettledResult<unknown>>,
  subject: (item: T) => string
): number => {
  let failed = 0;
  let firstFatal: { reason: unknown; subject: string } | undefined;
  results.forEach((result, index) => {
    if (result.status !== 'rejected') return;
    failed++;
    if (failureClass(result.reason, 'report') === 'fatal') {
      firstFatal ??= { reason: result.reason, subject: subject(items[index]) };
    }
  });
  if (firstFatal) {
    throw new FatalReadError(step, firstFatal, failed, items.length);
  }
  return failed;
};

/**
 * Runs `task` once more after a short wait when the first attempt fails with a transient error,
 * waiting as long as the server asked (`retry-after`) when it did.
 */
const withOneRetry = async <T>(task: () => Promise<T>): Promise<T> => {
  try {
    return await task();
  } catch (error) {
    // 404s and parse failures are deterministic: retrying only delays the same failure.
    const { retry, retryAfterMs } = isRetryable(error);
    if (!retry) throw error;
    await sleep(Math.min(retryAfterMs ?? RETRY_DELAY_MS, MAX_RETRY_AFTER_MS));
    return task();
  }
};

/** Runs `fn` over `items`, at most FETCH_CONCURRENCY at a time, without failing on one error. */
const settleAll = <T, R>(
  items: T[],
  fn: (item: T) => Promise<R>
): Promise<Array<PromiseSettledResult<R>>> => {
  const limit = pLimit(FETCH_CONCURRENCY);
  return Promise.allSettled(items.map((item) => limit(() => fn(item))));
};

export const transcriptCmd: Command<void> = {
  name: 'transcript',
  description: `
  Print the same examples of two or more experiments side by side: the question, the expected
  answer, each experiment's answer per repetition, its tool trail, token totals and evaluator
  scores. Examples are sorted by the largest score gap between the experiments.

  Usage:
    node scripts/evals transcript <experiment-id> <experiment-id> [<experiment-id> ...]

  Options:
    --format          Output format: "md" (default) or "html"
    --output          Write the report to a file instead of stdout
    --sort-evaluator  Evaluator whose per-example gap orders the examples (default "${DEFAULT_SORT_EVALUATOR}")
    --suite           Suite ID; resolves base build IDs to full experiment IDs and filters scores
    --space-ids       Spaces the experiments were run in (same value as "evals run")

  Environment:
    EVAL_KBN_URL      Target Kibana URL (defaults to localhost)
    EVAL_KBN_API_KEY  API key for authenticating to the target Kibana
    EVAL_SPACE_IDS    Spaces the experiments were run in (same as --space-ids)
  `,
  flags: {
    string: ['format', 'output', 'sort-evaluator', 'suite', 'space-ids'],
    help: `
      --format          "md" (default) or "html"
      --output          Write the report to a file instead of stdout
      --sort-evaluator  Evaluator whose gap orders the examples (default "${DEFAULT_SORT_EVALUATOR}")
      --suite           Suite ID; resolves base build IDs and filters scores
      --space-ids       Spaces the experiments were run in
    `,
  },
  run: async ({ flags, flagsReader }) => {
    // The report goes to stdout, so progress and warnings go to stderr: a redirected report
    // must not contain them.
    const progress = createStderrLog(flags);
    const positionals = flagsReader.getPositionals();
    const format = flagsReader.string('format') ?? 'md';
    const outputPath = flagsReader.string('output');
    const sortEvaluator = flagsReader.string('sort-evaluator') ?? DEFAULT_SORT_EVALUATOR;
    const suiteId = flagsReader.string('suite');
    const spaceIds = readSpaceIdsFlag(flagsReader) ?? getSpaceIdsFromEnv();

    if (format !== 'md' && format !== 'html') {
      throw createFlagError('--format must be "md" or "html".');
    }

    if (positionals.length < 2) {
      throw createFlagError(
        'At least two experiment IDs are required. Example: node scripts/evals transcript <experiment-id> <experiment-id>. Configure target Kibana with EVAL_KBN_URL and EVAL_KBN_API_KEY.'
      );
    }

    const evalsClient = await createEvalsClientFromEnv(progress, spaceIds);

    // A base build ID (no "::" parts) is resolved to the full composite execution ID so the
    // server's exact-term metadata.execution_id query finds the scores.
    const experimentIds = await Promise.all(
      positionals.map(async (id) => {
        if (!suiteId || id.includes('::')) return id;
        const resolved = await evalsClient.findLatestExperimentForBuild({
          suiteId,
          baseExecutionId: id,
        });
        if (resolved) {
          progress.info(`Resolved experiment ${id} → ${resolved.executionId}`);
          return resolved.executionId;
        }
        progress.warning(`Could not resolve experiment for base ID "${id}"; using raw ID.`);
        return id;
      })
    );

    const loaded = await Promise.all(
      experimentIds.map(async (experimentId): Promise<TranscriptExperiment> => {
        const { scores, capped } = await evalsClient.getExperimentScoresWithTotal(
          experimentId,
          suiteId ? { suiteId, executionId: experimentId } : undefined
        );
        if (scores.length === 0) {
          throw new Error(`No scores found for experiment ID: ${experimentId}`);
        }
        return { experimentId, scores, capped };
      })
    );

    // Filtered once, before any detail or trace fetch, so an empty overlap fails early.
    const { experiments, droppedExamples } = filterToOverlappingExamples(loaded);

    // Stored input/output per repetition. Missing output is not an error: the trace is the fallback.
    const refs = collectRepetitionRefs(experiments);
    progress.info(`Reading stored output for ${refs.length} example repetition(s)...`);
    const details = new Map<string, StoredExampleDetails | null>();
    const detailResults = await settleAll(refs, (ref) =>
      withOneRetry(() =>
        evalsClient.getExperimentExampleDetails(
          ref.experimentId,
          ref.datasetId,
          ref.exampleId,
          ref.repetitionIndex,
          { ...exampleDetailsFilters(suiteId, ref.experimentId), retries: 0 }
        )
      )
    );
    // A 401 or a down server on every read would render as a complete report of "unavailable"
    // cells, so those end the command before any further read, as does any other failure but a
    // 404; a 404 degrades to the trace.
    const detailFailures = throwIfFatal(
      'stored output',
      refs,
      detailResults,
      (ref) => `for ${ref.experimentId} example ${ref.exampleId} repetition ${ref.repetitionIndex}`
    );
    let firstDetailFailure: string | undefined;
    detailResults.forEach((result, index) => {
      const key = repetitionKey(refs[index]);
      if (result.status === 'rejected') {
        firstDetailFailure ??= describeDegradedFailure(result.reason);
        details.set(key, null);
        return;
      }
      const { example, task } = result.value;
      details.set(key, { input: example.input ?? null, output: task.output ?? null });
    });
    if (detailFailures > 0) {
      progress.warning(
        `Could not read stored output for ${detailFailures} repetition(s) (first failure: ${firstDetailFailure}); falling back to traces.`
      );
    }

    // Traces are only needed where stored output has no answer or no tool trail, but tokens only
    // exist on traces, so read every trace once.
    const traceModels = new Map<string, string | undefined>();
    for (const { scores } of experiments) {
      for (const { task } of scores) {
        if (task.trace_id && !traceModels.has(task.trace_id)) {
          traceModels.set(task.trace_id, task.model?.id);
        }
      }
    }
    const traceIds = [...traceModels.keys()];
    progress.info(`Reading ${traceIds.length} trace(s)...`);
    const traces = new Map<string, TraceSummary | null>();
    const traceResults = await settleAll(traceIds, (traceId) =>
      withOneRetry(() => evalsClient.getTrace(traceId))
    );
    const traceFailures = throwIfFatal('trace', traceIds, traceResults, (traceId) => traceId);
    let firstTraceFailure: string | undefined;
    let modelMismatches = 0;
    traceResults.forEach((result, index) => {
      const traceId = traceIds[index];
      if (result.status === 'rejected') {
        firstTraceFailure ??= describeDegradedFailure(result.reason);
        traces.set(traceId, null);
        return;
      }
      const summary = summarizeTraceSpans(result.value, traceModels.get(traceId)) ?? null;
      if (summary?.subjectChatSpans === 0) modelMismatches++;
      traces.set(traceId, summary);
    });
    if (traceFailures > 0) {
      progress.warning(
        `Could not read ${traceFailures} trace(s) (first failure: ${firstTraceFailure}); they are shown as unavailable.`
      );
    }
    if (modelMismatches > 0) {
      progress.warning(
        `${modelMismatches} trace(s) have no chat span for the model they were scored under; their answers come from the stored task output where present, and are unavailable otherwise.`
      );
    }

    const scoredByDataset = collectScoredExamples(experiments, details);
    const expected = new Map<string, unknown>();
    const expectedByPosition = new Set<string>();
    // Written into the report, so a reader of the file sees why the expected column is missing
    // what it is missing; the report's warnings are logged once below.
    const unreadDatasets: string[] = [];
    for (const [datasetId, scoredExamples] of scoredByDataset) {
      let dataset: Awaited<ReturnType<typeof evalsClient.fetchDatasetById>>;
      try {
        dataset = await withOneRetry(() => evalsClient.fetchDatasetById(datasetId));
      } catch (error) {
        if (failureClass(error, 'dataset') === 'fatal') {
          throw new FatalReadError('dataset', { reason: error, subject: datasetId }, 1, 1);
        }
        unreadDatasets.push(
          `Could not read dataset ${datasetId} (${describeDegradedFailure(
            error
          )}); its expected answers are omitted.`
        );
        continue;
      }
      if (!dataset) {
        unreadDatasets.push(
          `Dataset ${datasetId} was not found; its expected answers are omitted.`
        );
        continue;
      }
      const matched = expectedOutputsByExample(datasetId, dataset.examples, scoredExamples);
      matched.expected.forEach((output, key) => expected.set(key, output));
      matched.byPosition.forEach((key) => expectedByPosition.add(key));
    }

    const hydration: TranscriptHydration = {
      details,
      traces,
      expected,
      expectedByPosition,
      unreadDatasets,
    };
    const report = buildTranscriptReport({
      experiments,
      droppedExamples,
      hydration,
      sortEvaluator,
    });
    for (const warning of report.warnings) {
      progress.warning(warning);
    }

    const rendered =
      format === 'html' ? renderTranscriptHtml(report) : renderTranscriptMarkdown(report);

    if (outputPath) {
      Fs.writeFileSync(outputPath, rendered);
      progress.info(`Transcript report written to ${outputPath}`);
    } else {
      process.stdout.write(rendered);
    }
  },
};
