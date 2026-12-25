/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/** What the run record says about one seeded alert. */
export type AlertVerdict = {
  alert_id: string;
  expected: 'false_positive' | 'true_positive';
} & (
  | { classification: string; confidence_score: number; rationale: string }
  | { verdict: 'missing' }
);

/** The part of a workflow execution the verdicts and the floor are read from. */
export interface RunContext {
  context?: Record<string, unknown>;
}

interface AnalysisVerdict {
  alert_id: string;
  classification: string;
  confidence_score: number;
  rationale: string;
}

const verdictsOf = (run: RunContext): AnalysisVerdict[] | undefined => {
  const output = run.context?.output as { verdicts?: unknown } | undefined;
  return Array.isArray(output?.verdicts) ? (output.verdicts as AnalysisVerdict[]) : undefined;
};

/**
 * One entry per seeded alert, the first half expected to be false positives. Undefined when no
 * analysis run has a readable output; a later run wins over an earlier one.
 */
export const collectVerdicts = (
  alertIds: readonly string[],
  analysisRuns: readonly RunContext[]
): AlertVerdict[] | undefined => {
  const outputs = analysisRuns.flatMap((run) => {
    const verdicts = verdictsOf(run);
    return verdicts ? [verdicts] : [];
  });
  if (outputs.length === 0) {
    return undefined;
  }
  const byId = new Map(outputs.flat().map((verdict) => [verdict.alert_id, verdict]));
  return alertIds.map((alertId, index): AlertVerdict => {
    const base: Pick<AlertVerdict, 'alert_id' | 'expected'> = {
      alert_id: alertId,
      expected: index < alertIds.length / 2 ? 'false_positive' : 'true_positive',
    };
    const found = byId.get(alertId);
    return found
      ? {
          ...base,
          classification: found.classification,
          confidence_score: found.confidence_score,
          rationale: found.rationale,
        }
      : { ...base, verdict: 'missing' };
  });
};

/** The `confidence_floor` input of the batch runs, or undefined when none holds a number. */
export const confidenceFloorOf = (batchRuns: readonly RunContext[]): number | undefined => {
  for (const { context } of batchRuns) {
    const inputs = context?.inputs as { confidence_floor?: unknown } | undefined;
    if (typeof inputs?.confidence_floor === 'number') {
      return inputs.confidence_floor;
    }
  }
};

export type CloseHalf = 'not_exercised' | 'broken' | 'exercised';

/**
 * Tells a run with nothing to close from a chain that broke. A candidate is a false positive at
 * or above the floor. Without readable verdicts or a floor, or with an unread analysis run, no
 * run is called `not_exercised`.
 */
export const closeHalfOf = ({
  verdicts,
  confidenceFloor,
  closeHalfCompleted,
  analysisRunUnread,
}: {
  verdicts: readonly AlertVerdict[] | undefined;
  confidenceFloor: number | undefined;
  /** Whether each of the four close-half workflows has a completed run. */
  closeHalfCompleted: boolean;
  /** An alert of an unread analysis run could be a candidate. */
  analysisRunUnread: boolean;
}): CloseHalf => {
  const nothingToClose =
    !analysisRunUnread &&
    verdicts !== undefined &&
    confidenceFloor !== undefined &&
    !verdicts.some(
      (verdict) =>
        'classification' in verdict &&
        verdict.classification === 'false_positive' &&
        verdict.confidence_score >= confidenceFloor
    );
  if (nothingToClose) {
    return 'not_exercised';
  }
  return closeHalfCompleted ? 'exercised' : 'broken';
};

/** The failure message of a run that had nothing to close. */
export const notExercisedMessage = (
  verdicts: readonly AlertVerdict[],
  confidenceFloor: number
): string =>
  [
    `close_half: not_exercised. No alert was a false_positive at or above the confidence floor ${confidenceFloor}, so the close half never ran:`,
    ...verdicts.map((verdict) => {
      const answer =
        'classification' in verdict
          ? `${verdict.classification} at ${verdict.confidence_score}`
          : 'no verdict';
      return `- ${verdict.alert_id} (expected ${verdict.expected}): ${answer}`;
    }),
  ].join('\n');
