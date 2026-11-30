/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import * as cli from '.';

describe('evals CLI entry point', () => {
  it('loads every command module and exposes run()', () => {
    // Importing the entry point evaluates each command module; a broken import in any of them
    // fails here rather than at `node scripts/evals <command>`.
    expect(typeof cli.run).toBe('function');
  });
});
