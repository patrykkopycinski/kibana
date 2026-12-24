/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

/**
 * The `alertzero` servers, for journey tests that take longer than 5 minutes per spec file. The
 * name differs only because Scout pairs `test/scout_<name>` with the config set `<name>`, and
 * `test/scout_alertzero_journeys` is listed in `excluded_configs` so CI does not run it.
 *
 * Usage:
 *   node scripts/scout.js start-server --arch stateful --domain classic --serverConfigSet alertzero_journeys
 */
export { servers } from '../../alertzero/stateful/classic.stateful.config';
