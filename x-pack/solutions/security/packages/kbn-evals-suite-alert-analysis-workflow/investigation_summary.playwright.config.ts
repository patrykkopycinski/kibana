/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { createPlaywrightEvalsConfig } from '@kbn/evals';

/** The investigation summary spec only; it needs AlertZero's managed workflows. */
export default createPlaywrightEvalsConfig({
  testDir: `${__dirname}/evals`,
  testIgnore: [
    '**/alert_analysis_classification.spec.ts',
    '**/alert_analysis_batch.spec.ts',
    '**/alert_analysis_behavior.spec.ts',
  ],
  timeout: 15 * 60_000,
});
