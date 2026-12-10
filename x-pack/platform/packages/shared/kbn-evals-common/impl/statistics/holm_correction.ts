/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/**
 * Holm-Bonferroni step-down adjustment, in input order, capped at 1. Non-finite inputs are not
 * p-values: they stay out of the family, so they do not inflate the correction, and come back as NaN.
 */
export const holmBonferroniAdjust = (pValues: readonly number[]): number[] => {
  const family = pValues
    .map((p, index) => ({ p, index }))
    .filter(({ p }) => Number.isFinite(p))
    .sort((a, b) => a.p - b.p);
  const m = family.length;

  const adjusted = new Array<number>(pValues.length).fill(NaN);
  let runningMax = 0;
  family.forEach(({ p, index }, rank) => {
    runningMax = Math.max(runningMax, Math.min(1, (m - rank) * p));
    adjusted[index] = runningMax;
  });
  return adjusted;
};
