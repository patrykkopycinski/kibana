/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { createPlaywrightConfig } from '@kbn/scout-security';

/**
 * AlertZero worker journeys that take longer than 5 minutes per spec file. This config must stay
 * in `excluded_configs` in `.buildkite/scout_ci_config.yml`, so run it by hand after changing a
 * worker. Fixtures are shared with `scout_alertzero/api`.
 */
export default createPlaywrightConfig({
  testDir: './tests',
  workers: 1,
});
