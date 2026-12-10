/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { mcnemar, wilcoxonSignedRank } from '@elastic/statistics';
import type { ComparisonResult } from '../schemas/experiments/compare_experiments_route.gen';

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);

/** Smallest two-sided p-value the row's test can produce with `n` pairs, whatever the scores. */
export const minimumReachablePValue = (
  testId: ComparisonResult['hypothesisTest']['id'],
  n: number
): number => {
  if (n < 1) return 1;
  switch (testId) {
    case 'paired_t':
      return 0;
    case 'mcnemar':
      // Every pair discordant the same way.
      return mcnemar(Array(n).fill(1), Array(n).fill(0)).pValue ?? 1;
    case 'wilcoxon_signed_rank': {
      // Every difference with the same sign. Both shapes are tried: the library's choice between
      // the exact, permutation and normal methods depends on n and the ties, so neither alone
      // is the minimum for every n.
      const zeros = Array(n).fill(0);
      const distinct = wilcoxonSignedRank(range(n), zeros).pValue ?? 1;
      const tied = wilcoxonSignedRank(Array(n).fill(1), zeros).pValue ?? 1;
      return Math.min(distinct, tied);
    }
  }
};
