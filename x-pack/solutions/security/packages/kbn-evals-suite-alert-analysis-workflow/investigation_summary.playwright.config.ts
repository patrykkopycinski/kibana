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
  testMatch: ['**/alert_analysis_investigation_summary.spec.ts'],
  timeout: 15 * 60_000,
});
