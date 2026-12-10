/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ComparisonResult } from '../schemas/experiments/compare_experiments_route.gen';
import { holmBonferroniAdjust } from './holm_correction';
import { minimumReachablePValue } from './reachable_p_value';

export type GateVerdict = 'pass' | 'warn' | 'fail';

export interface RegressionReportThresholds {
  /**
   * Worse-direction change in the slice mean, as a fraction of the baseline mean, at
   * which the slice fails — but only together with statistical significance, so a large
   * swing on a noisy slice does not fail on its own.
   */
  failRelativeChange: number;
  /** Worse-direction fractional change at which the slice warns, significant or not. */
  warnRelativeChange: number;
  /** Significance level a change must also meet to fail (p-value of the paired test). */
  alpha: number;
}

export interface RegressionReportConfig {
  defaults: RegressionReportThresholds;
  /** Per-evaluator overrides, keyed by evaluator name as it appears in the scores. */
  evaluators?: Record<string, Partial<RegressionReportThresholds>>;
  /**
   * Evaluators whose slices are reported but never gated: their comparisons stay in the
   * report, yet they cannot warn or fail the verdict. For metrics whose no-change noise
   * floor drowns the gate (measured via repeat runs), until the noise source is understood.
   */
  excludeEvaluators?: string[];
  /**
   * `holm` judges significance on the Holm-Bonferroni adjusted p-value over the gated slices,
   * so a run with many slices does not fail on one lucky p. Defaults to `none`: the thresholds
   * were calibrated on raw p-values.
   */
  multipleComparisons?: 'none' | 'holm';
}

/**
 * Starting values from the regression-evals design: to be tuned once the noise floor of
 * the suite is measured, which is why a gates JSON file can override them per run.
 */
export const DEFAULT_REGRESSION_REPORT_CONFIG: RegressionReportConfig = {
  defaults: {
    failRelativeChange: 0.15,
    warnRelativeChange: 0.08,
    alpha: 0.05,
  },
};

export interface GateResult {
  datasetId: string;
  datasetName: string;
  evaluatorName: string;
  verdict: GateVerdict;
  /**
   * Worse-direction change in the slice mean as a fraction of the baseline mean; always
   * positive. Null when there is nothing to measure against the gate: an improvement, a
   * neutral direction, or a zero baseline mean that no change can be relative to.
   * Excluded evaluators keep their computed value — only their verdict is forced to
   * pass — so the report can still state what the metric did.
   */
  relativeChange: number | null;
  pValue: number | null;
  /**
   * Holm-adjusted p-value that significance was judged on. Absent when no correction was
   * configured or the slice is outside the corrected family.
   */
  adjustedPValue?: number;
  reason: string;
}

export interface RegressionReport {
  /** The worst slice verdict: `fail` means a regression was detected. */
  verdict: GateVerdict;
  results: GateResult[];
  regressions: GateResult[];
  warnings: GateResult[];
}

const formatPercent = (fraction: number): string =>
  `${(fraction * 100).toFixed(1).replace(/\.0$/, '')}%`;

// Floating-point slack for the threshold comparisons: a drop from 1 to 0.92 computes as
// 0.07999999999999996, which would slip under an exact 0.08 warn threshold. The slack is
// relative to the threshold, so a deliberately tiny threshold keeps its meaning instead
// of being flattened to zero by a fixed tolerance.
const RELATIVE_THRESHOLD_EPSILON = 1e-9;

const meetsThreshold = (relativeChange: number, threshold: number): boolean =>
  relativeChange >= threshold * (1 - RELATIVE_THRESHOLD_EPSILON);

type SliceGate = Pick<GateResult, 'verdict' | 'relativeChange' | 'reason'>;

const worseDirectionChange = (result: ComparisonResult): number =>
  result.direction === 'maximize'
    ? result.baseline.mean - result.target.mean
    : result.target.mean - result.baseline.mean;

/**
 * The verdict for slices that never reach the thresholds, or null when the slice is judged on
 * its p-value. Shared with the Holm family so the family is exactly the slices this skips past.
 */
const gateWithoutPValue = (result: ComparisonResult): SliceGate | null => {
  if (result.direction === 'neutral') {
    return {
      verdict: 'pass',
      relativeChange: null,
      reason: 'not comparable across runs (neutral direction)',
    };
  }

  // Improvements are reported by the comparison itself, never gated.
  if (worseDirectionChange(result) <= 0) {
    return { verdict: 'pass', relativeChange: null, reason: 'no worse-direction change' };
  }

  if (result.baseline.mean === 0) {
    // Any worsening from a zero baseline is unbounded in relative terms; flag it, but
    // never fail on it since the threshold has nothing to be relative to.
    return {
      verdict: 'warn',
      relativeChange: null,
      reason: 'worsened from a zero baseline mean',
    };
  }
  return null;
};

const gateSlice = (
  result: ComparisonResult,
  thresholds: RegressionReportThresholds,
  pValue: number | null,
  pLabel: string
): SliceGate => {
  const withoutPValue = gateWithoutPValue(result);
  if (withoutPValue) return withoutPValue;

  const worseChange = worseDirectionChange(result);
  const relativeChange = worseChange / Math.abs(result.baseline.mean);
  const significant = pValue != null && pValue < thresholds.alpha;

  if (meetsThreshold(relativeChange, thresholds.failRelativeChange) && significant) {
    return {
      verdict: 'fail',
      relativeChange,
      reason: `worsened ${formatPercent(relativeChange)} (${pLabel}=${pValue?.toFixed(4)})`,
    };
  }
  if (meetsThreshold(relativeChange, thresholds.warnRelativeChange) || significant) {
    return {
      verdict: 'warn',
      relativeChange,
      reason: significant
        ? `significant worsening of ${formatPercent(relativeChange)} (${pLabel}=${pValue?.toFixed(
            4
          )})`
        : `worsened ${formatPercent(relativeChange)} without significance`,
    };
  }
  return { verdict: 'pass', relativeChange, reason: 'within thresholds' };
};

/**
 * Explains a warning that no amount of evidence could have turned into a failure: the test
 * cannot produce a p-value below alpha with this few pairs. Report-only, the verdict stays.
 */
const withReachableFloor = (
  gated: SliceGate,
  result: ComparisonResult,
  alpha: number
): SliceGate => {
  if (gated.verdict !== 'warn' || gated.relativeChange === null || alpha <= 0) return gated;
  // sampleSize includes zero-difference pairs, which the Wilcoxon drops: the floor can be
  // lower than the test's real one, so the note can be missed but is never shown wrongly.
  const floor = minimumReachablePValue(result.hypothesisTest.id, result.sampleSize);
  if (!(floor >= alpha)) return gated;
  return {
    ...gated,
    reason: `${gated.reason} (cannot reach p<${alpha} with ${result.sampleSize} ${
      result.sampleSize === 1 ? 'pair' : 'pairs'
    })`,
  };
};

const isGated = (result: ComparisonResult, excluded: Set<string>): boolean =>
  gateWithoutPValue(result) === null &&
  !excluded.has(result.evaluatorName) &&
  result.pValue !== null &&
  Number.isFinite(result.pValue);

/** Holm-adjusted p-values keyed by result, over the slices that are actually gated. */
const adjustGatedPValues = (
  results: ComparisonResult[],
  excluded: Set<string>
): Map<ComparisonResult, number> => {
  const family = results.filter((result) => isGated(result, excluded));
  const adjusted = holmBonferroniAdjust(family.map(({ pValue }) => pValue as number));
  return new Map(family.map((result, i) => [result, adjusted[i]]));
};

/**
 * Applies regression gates to paired comparison results, one gate per (dataset,
 * evaluator) slice, and reports the worst verdict. Failing requires both the practical
 * threshold and significance, so neither noise nor a trivial-but-significant change
 * fails a run on its own.
 */
export function buildRegressionReport(
  results: ComparisonResult[],
  config: RegressionReportConfig = DEFAULT_REGRESSION_REPORT_CONFIG
): RegressionReport {
  const excluded = new Set(config.excludeEvaluators);
  const adjustedByResult =
    config.multipleComparisons === 'holm'
      ? adjustGatedPValues(results, excluded)
      : new Map<ComparisonResult, number>();
  const gateResults = results.map((result): GateResult => {
    const adjustedPValue = adjustedByResult.get(result);
    const common = {
      datasetId: result.datasetId,
      datasetName: result.datasetName,
      evaluatorName: result.evaluatorName,
      pValue: result.pValue,
      ...(adjustedPValue === undefined ? {} : { adjustedPValue }),
    };
    const thresholds: RegressionReportThresholds = {
      ...config.defaults,
      ...config.evaluators?.[result.evaluatorName],
    };
    const gated = withReachableFloor(
      gateSlice(
        result,
        thresholds,
        adjustedPValue ?? result.pValue,
        adjustedPValue === undefined ? 'p' : 'adjusted p'
      ),
      result,
      thresholds.alpha
    );
    if (excluded.has(result.evaluatorName)) {
      // Exclusion forces the verdict, never the measurement: the computed change stays
      // on the result so the report can say what the excluded metric did.
      return {
        ...common,
        verdict: 'pass',
        relativeChange: gated.relativeChange,
        reason: 'excluded from gating (reported only)',
      };
    }
    return { ...common, ...gated };
  });

  const regressions = gateResults.filter(({ verdict }) => verdict === 'fail');
  const warnings = gateResults.filter(({ verdict }) => verdict === 'warn');

  return {
    verdict: regressions.length > 0 ? 'fail' : warnings.length > 0 ? 'warn' : 'pass',
    results: gateResults,
    regressions,
    warnings,
  };
}
