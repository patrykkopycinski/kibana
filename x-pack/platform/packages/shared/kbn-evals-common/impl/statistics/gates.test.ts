/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ComparisonResult } from '../schemas/experiments/compare_experiments_route.gen';
import {
  buildRegressionReport,
  DEFAULT_REGRESSION_REPORT_CONFIG,
  type RegressionReportConfig,
} from './gates';

const slice = (overrides: Partial<ComparisonResult>): ComparisonResult =>
  ({
    datasetId: 'dataset-1',
    datasetName: 'Dataset 1',
    evaluatorName: 'Factuality',
    sampleSize: 30,
    baseline: { mean: 0.8, used: 30, missing: 0, stability: null },
    target: { mean: 0.8, used: 30, missing: 0, stability: null },
    repetitionWarning: false,
    pValue: 0.5,
    direction: 'maximize',
    metricType: 'continuous',
    hypothesisTest: { name: 'paired-t', statistic: 0 },
    ...overrides,
  }) as ComparisonResult;

describe('buildRegressionReport', () => {
  it('fails only when the worse-direction change passes the threshold with significance', () => {
    const report = buildRegressionReport([
      // 25% significant drop on a maximize metric: regression.
      slice({ target: { mean: 0.6, used: 30, missing: 0, stability: null }, pValue: 0.01 }),
      // Same drop without significance: warn, not fail.
      slice({
        evaluatorName: 'Relevance',
        target: { mean: 0.6, used: 30, missing: 0, stability: null },
        pValue: 0.2,
      }),
    ]);

    expect(report.verdict).toBe('fail');
    expect(report.regressions.map(({ evaluatorName }) => evaluatorName)).toEqual(['Factuality']);
    expect(report.warnings.map(({ evaluatorName }) => evaluatorName)).toEqual(['Relevance']);
    expect(report.regressions[0].relativeChange).toBeCloseTo(0.25);
  });

  it('never gates improvements, whatever their size and significance', () => {
    const report = buildRegressionReport([
      slice({ target: { mean: 0.99, used: 30, missing: 0, stability: null }, pValue: 0.0001 }),
      // On a minimize metric (e.g. tokens), a drop is the improvement.
      slice({
        evaluatorName: 'Input Tokens',
        direction: 'minimize',
        baseline: { mean: 1000, used: 30, missing: 0, stability: null },
        target: { mean: 500, used: 30, missing: 0, stability: null },
        pValue: 0.0001,
      }),
    ]);

    expect(report.verdict).toBe('pass');
    expect(report.results.every(({ verdict }) => verdict === 'pass')).toBe(true);
  });

  it('gates minimize metrics on increases and warns on significant sub-threshold changes', () => {
    const report = buildRegressionReport([
      // 20% significant token increase: regression.
      slice({
        evaluatorName: 'Input Tokens',
        direction: 'minimize',
        baseline: { mean: 1000, used: 30, missing: 0, stability: null },
        target: { mean: 1200, used: 30, missing: 0, stability: null },
        pValue: 0.001,
      }),
      // 2% significant increase: under both thresholds, but significance still warns.
      slice({
        evaluatorName: 'Output Tokens',
        direction: 'minimize',
        baseline: { mean: 1000, used: 30, missing: 0, stability: null },
        target: { mean: 1020, used: 30, missing: 0, stability: null },
        pValue: 0.001,
      }),
    ]);

    expect(report.regressions.map(({ evaluatorName }) => evaluatorName)).toEqual(['Input Tokens']);
    expect(report.warnings.map(({ evaluatorName }) => evaluatorName)).toEqual(['Output Tokens']);
  });

  it('skips neutral slices and refuses to fail on a zero baseline mean', () => {
    const report = buildRegressionReport([
      slice({ evaluatorName: 'Analysis', direction: 'neutral', pValue: null }),
      slice({
        evaluatorName: 'Errors',
        direction: 'minimize',
        baseline: { mean: 0, used: 30, missing: 0, stability: null },
        target: { mean: 3, used: 30, missing: 0, stability: null },
        pValue: 0.001,
      }),
    ]);

    expect(report.verdict).toBe('warn');
    expect(report.results.find((r) => r.evaluatorName === 'Analysis')?.verdict).toBe('pass');
    const zeroBaseline = report.results.find((r) => r.evaluatorName === 'Errors');
    expect(zeroBaseline?.verdict).toBe('warn');
    expect(zeroBaseline?.relativeChange).toBeNull();
  });

  it('gates changes landing exactly on a threshold despite floating-point error', () => {
    const report = buildRegressionReport([
      // 1 - 0.92 computes as 0.07999999999999996: exactly the 8% warn boundary.
      slice({
        baseline: { mean: 1, used: 30, missing: 0, stability: null },
        target: { mean: 0.92, used: 30, missing: 0, stability: null },
        pValue: 0.2,
      }),
      // 1 - 0.85 at the 15% fail boundary, with significance.
      slice({
        evaluatorName: 'Relevance',
        baseline: { mean: 1, used: 30, missing: 0, stability: null },
        target: { mean: 0.85, used: 30, missing: 0, stability: null },
        pValue: 0.01,
      }),
    ]);

    expect(report.results.find((r) => r.evaluatorName === 'Factuality')?.verdict).toBe('warn');
    expect(report.results.find((r) => r.evaluatorName === 'Relevance')?.verdict).toBe('fail');
  });

  it('does not let the float slack erase a deliberately tiny threshold', () => {
    const report = buildRegressionReport(
      [
        // A 1e-12 nonsignificant worsening sits three orders of magnitude under the 1e-9
        // warn threshold: a fixed absolute tolerance would gate it anyway.
        slice({
          baseline: { mean: 1, used: 30, missing: 0, stability: null },
          target: { mean: 1 - 1e-12, used: 30, missing: 0, stability: null },
          pValue: 0.9,
        }),
      ],
      {
        defaults: { ...DEFAULT_REGRESSION_REPORT_CONFIG.defaults, warnRelativeChange: 1e-9 },
      }
    );

    expect(report.verdict).toBe('pass');
  });

  it('reports excluded evaluators without letting them warn or fail', () => {
    const report = buildRegressionReport(
      [
        // 100% significant collapse on an excluded evaluator: reported, never gated.
        slice({
          evaluatorName: 'HitRate@10',
          baseline: { mean: 0.9, used: 20, missing: 0, stability: null },
          target: { mean: 0, used: 20, missing: 0, stability: null },
          pValue: 0.0001,
        }),
        // A gated evaluator in the same run still fails as usual.
        slice({ target: { mean: 0.6, used: 30, missing: 0, stability: null }, pValue: 0.01 }),
      ],
      { ...DEFAULT_REGRESSION_REPORT_CONFIG, excludeEvaluators: ['HitRate@10'] }
    );

    expect(report.verdict).toBe('fail');
    expect(report.regressions.map(({ evaluatorName }) => evaluatorName)).toEqual(['Factuality']);
    const excluded = report.results.find((r) => r.evaluatorName === 'HitRate@10');
    expect(excluded?.verdict).toBe('pass');
    expect(excluded?.reason).toBe('excluded from gating (reported only)');
    // Exclusion forces the verdict only: the measured change stays on the result so the
    // report can still say what the excluded metric did (here a 100% collapse).
    expect(excluded?.relativeChange).toBeCloseTo(1, 10);
  });

  it('applies per-evaluator overrides on top of the defaults', () => {
    const report = buildRegressionReport(
      [
        // 10% significant drop: passes the 15% default but fails a stricter override.
        slice({ target: { mean: 0.72, used: 30, missing: 0, stability: null }, pValue: 0.01 }),
      ],
      {
        ...DEFAULT_REGRESSION_REPORT_CONFIG,
        evaluators: { Factuality: { failRelativeChange: 0.05 } },
      }
    );

    expect(report.verdict).toBe('fail');
  });
});

describe('buildRegressionReport with multiple comparisons', () => {
  const HOLM: RegressionReportConfig = {
    ...DEFAULT_REGRESSION_REPORT_CONFIG,
    multipleComparisons: 'holm',
  };
  const significantDrop = (evaluatorName: string, pValue: number): ComparisonResult =>
    slice({
      evaluatorName,
      target: { mean: 0.6, used: 30, missing: 0, stability: null },
      pValue,
    });

  it('leaves every verdict and reason unchanged when no correction is configured', () => {
    const results = [
      significantDrop('Factuality', 0.01),
      slice({
        evaluatorName: 'Relevance',
        target: { mean: 0.6, used: 30, missing: 0, stability: null },
        pValue: 0.2,
      }),
      slice({ evaluatorName: 'Analysis', direction: 'neutral', pValue: null }),
      slice({
        evaluatorName: 'Errors',
        direction: 'minimize',
        baseline: { mean: 0, used: 30, missing: 0, stability: null },
        target: { mean: 3, used: 30, missing: 0, stability: null },
        pValue: 0.001,
      }),
      slice({
        evaluatorName: 'Improved',
        target: { mean: 0.99, used: 30, missing: 0, stability: null },
      }),
    ];

    const report = buildRegressionReport(results, DEFAULT_REGRESSION_REPORT_CONFIG);

    expect(report.verdict).toBe('fail');
    expect(report.results.map(({ verdict }) => verdict)).toEqual([
      'fail',
      'warn',
      'pass',
      'warn',
      'pass',
    ]);
    expect(report.results.find((r) => r.evaluatorName === 'Factuality')?.reason).toBe(
      'worsened 25% (p=0.0100)'
    );
    expect(report.results.every((r) => !('adjustedPValue' in r))).toBe(true);
  });

  it('flips a borderline fail to warn once the Holm-adjusted p misses alpha', () => {
    // p=0.03 is significant on its own, but the smallest of a family of two comes out at 0.06.
    const results = [significantDrop('Factuality', 0.03), significantDrop('Relevance', 0.04)];

    expect(buildRegressionReport(results).verdict).toBe('fail');

    const report = buildRegressionReport(results, HOLM);

    expect(report.verdict).toBe('warn');
    expect(report.regressions).toEqual([]);
    expect(report.results.map(({ verdict }) => verdict)).toEqual(['warn', 'warn']);
    expect(
      report.results.map(({ pValue, adjustedPValue }) => ({ pValue, adjustedPValue }))
    ).toEqual([
      { pValue: 0.03, adjustedPValue: 0.06 },
      { pValue: 0.04, adjustedPValue: 0.06 },
    ]);
    expect(report.results[0].reason).toBe('worsened 25% without significance');
  });

  it('counts only gated slices towards the family', () => {
    // Two gated slices give 0.02 -> 0.04. Counting the excluded and neutral ones would give 0.08.
    const report = buildRegressionReport(
      [
        significantDrop('Factuality', 0.02),
        significantDrop('HitRate@10', 0.02),
        significantDrop('Relevance', 0.9),
        slice({ evaluatorName: 'Analysis', direction: 'neutral', pValue: 0.9 }),
      ],
      { ...HOLM, excludeEvaluators: ['HitRate@10'] }
    );

    const factuality = report.results.find((r) => r.evaluatorName === 'Factuality');
    expect(factuality?.adjustedPValue).toBeCloseTo(0.04, 10);
    expect(factuality?.verdict).toBe('fail');
  });

  it('keeps improved and zero-baseline slices out of the family', () => {
    // Only the worsened slice is gated, so its adjusted p stays 0.03. Counting the improved
    // slice (p=0.9) or the zero-baseline slice would double it to 0.06 and flip fail to warn.
    const report = buildRegressionReport(
      [
        significantDrop('Factuality', 0.03),
        slice({
          evaluatorName: 'Improved',
          target: { mean: 0.95, used: 30, missing: 0, stability: null },
          pValue: 0.9,
        }),
        slice({
          evaluatorName: 'Errors',
          direction: 'minimize',
          baseline: { mean: 0, used: 30, missing: 0, stability: null },
          target: { mean: 3, used: 30, missing: 0, stability: null },
          pValue: 0.9,
        }),
      ],
      HOLM
    );

    const [factuality, improved, errors] = report.results;
    expect(factuality.adjustedPValue).toBeCloseTo(0.03, 10);
    expect(factuality.verdict).toBe('fail');
    expect(improved).not.toHaveProperty('adjustedPValue');
    expect(errors).not.toHaveProperty('adjustedPValue');
  });

  it('writes "1 pair" when the floor note concerns a single pair', () => {
    const report = buildRegressionReport([
      slice({
        sampleSize: 1,
        target: { mean: 0.6, used: 1, missing: 0, stability: null },
        baseline: { mean: 0.8, used: 1, missing: 0, stability: null },
        pValue: 1,
        hypothesisTest: { id: 'wilcoxon_signed_rank', method: 'exact', statistic: 0 },
      }),
    ]);

    expect(report.results[0].reason).toBe(
      'worsened 25% without significance (cannot reach p<0.05 with 1 pair)'
    );
  });

  it('omits the floor note when alpha is not positive', () => {
    const report = buildRegressionReport(
      [
        slice({
          sampleSize: 5,
          target: { mean: 0.6, used: 5, missing: 0, stability: null },
          baseline: { mean: 0.8, used: 5, missing: 0, stability: null },
          pValue: 0.0625,
          hypothesisTest: { id: 'wilcoxon_signed_rank', method: 'exact', statistic: 0 },
        }),
      ],
      { defaults: { ...DEFAULT_REGRESSION_REPORT_CONFIG.defaults, alpha: 0 } }
    );

    expect(report.results[0].reason).toBe('worsened 25% without significance');
  });

  it('states when a slice has too few pairs for its test to reach alpha', () => {
    // Five pairs of a Wilcoxon test cannot go below 2/2^5 = 0.0625.
    const small = slice({
      evaluatorName: 'Small',
      sampleSize: 5,
      target: { mean: 0.6, used: 5, missing: 0, stability: null },
      baseline: { mean: 0.8, used: 5, missing: 0, stability: null },
      pValue: 0.0625,
      hypothesisTest: { id: 'wilcoxon_signed_rank', method: 'exact', statistic: 0 },
    });

    const report = buildRegressionReport([small]);

    expect(report.verdict).toBe('warn');
    const result = report.results[0];
    expect(result.reason).toBe(
      'worsened 25% without significance (cannot reach p<0.05 with 5 pairs)'
    );
  });

  it('does not state the floor when alpha is reachable', () => {
    const report = buildRegressionReport([
      slice({ target: { mean: 0.6, used: 30, missing: 0, stability: null }, pValue: 0.0625 }),
    ]);

    expect(report.results[0].reason).not.toMatch(/cannot reach/);
  });
});
