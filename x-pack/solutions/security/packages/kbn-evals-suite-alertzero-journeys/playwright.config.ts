/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { createPlaywrightEvalsConfig } from '@kbn/evals';

export default createPlaywrightEvalsConfig({
  testDir: `${__dirname}/evals`,
  // One real-model run of each journey: every repetition costs money. A Worker drops a second
  // concurrent trigger in a space, so the journeys also run one at a time.
  repetitions: 1,
  workers: 1,
  timeout: 30 * 60_000,
});
