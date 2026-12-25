/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { AlertState } from '@kbn/alertzero-journey-harness';

/**
 * What the model got right on the J1 seed, whose first half are false positives. Recorded in
 * the run record, never asserted.
 */
export const j1Quality = (states: readonly AlertState[]) => {
  const falsePositives = states.slice(0, states.length / 2);
  const truePositives = states.slice(states.length / 2);
  return {
    fp_alerts_closed: falsePositives.filter(
      ({ status, reason }) => status === 'closed' && reason === 'false_positive'
    ).length,
    fp_alerts_total: falsePositives.length,
    tp_alerts_open: truePositives.filter(({ status }) => status === 'open').length,
    tp_alerts_total: truePositives.length,
    alert_states: states,
  };
};
