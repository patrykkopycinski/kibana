/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { compareScores } from './compare';
import { buildSliceKey, type PairedScore, type RepetitionStats } from './pairing';
import { minimumReachablePValue } from './reachable_p_value';

const makePairs = (target: number[], baseline: number[]): PairedScore[] =>
  target.map((scoreTarget, i) => ({
    datasetId: 'ds-1',
    datasetName: 'Dataset One',
    evaluatorName: 'Correctness',
    scoreTarget,
    scoreBaseline: baseline[i],
    direction: 'maximize',
  }));

const noRepetitions: RepetitionStats = {
  target: { used: 0, missing: 0, stability: null },
  baseline: { used: 0, missing: 0, stability: null },
  repetitionWarning: false,
};

describe('minimumReachablePValue', () => {
  it('returns the exact floors of the rank and count tests', () => {
    expect(minimumReachablePValue('wilcoxon_signed_rank', 10)).toBeCloseTo(2 / 2 ** 10, 12);
    expect(minimumReachablePValue('mcnemar', 10)).toBeCloseTo(1 / 2 ** 10, 12);
  });

  it('has no floor for the paired t-test and none to reach without pairs', () => {
    expect(minimumReachablePValue('paired_t', 10)).toBe(0);
    expect(minimumReachablePValue('wilcoxon_signed_rank', 0)).toBe(1);
  });

  it('is never above what the shared comparison returns for any sample', () => {
    // The library picks the exact, permutation or normal method from n and the ties, and the
    // lowest p comes from all-equal magnitudes at some sizes and distinct ones at others.
    const samples: Array<[number[], number[]]> = [
      [Array(14).fill(0.2), Array(14).fill(0.8)],
      [Array.from({ length: 14 }, (_, i) => i / 20), Array(14).fill(0.9)],
      [Array.from({ length: 30 }, (_, i) => (i % 3) / 10), Array(30).fill(0.9)],
      [Array(60).fill(0.2), Array(60).fill(0.8)],
    ];
    for (const [target, baseline] of samples) {
      const pairs = makePairs(target, baseline);
      const repetitions = new Map([[buildSliceKey('ds-1', 'Correctness'), noRepetitions]]);
      const [result] = compareScores(pairs, repetitions);
      expect(
        minimumReachablePValue(result.hypothesisTest.id, result.sampleSize)
      ).toBeLessThanOrEqual(result.pValue as number);
    }
  });
});
