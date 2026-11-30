/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0;
 */

import { RunWithCommands } from '@kbn/dev-cli-runner';

jest.mock('@kbn/dev-cli-runner', () => ({
  RunWithCommands: jest.fn().mockImplementation(() => ({ execute: jest.fn() })),
}));

import * as cli from '.';

describe('evals CLI entry point', () => {
  it('loads every command module and exposes run()', async () => {
    // Importing the entry point evaluates each command module; a broken import in any of them
    // fails here rather than at `node scripts/evals <command>`.
    expect(typeof cli.run).toBe('function');
    await cli.run();
    expect(jest.mocked(RunWithCommands).mock.calls[0][0]).toMatchObject({
      description: 'Evals CLI',
    });
  });

  it('registers every command with the runner, by the name it is invoked as', async () => {
    await cli.run();
    // The runner finds a command by this name (`commands.find((c) => c.name === commandName)`), so
    // a command that is defined but left out of this list cannot be run. The list is optional to
    // the runner, so its absence is itself a failure.
    const commands = jest.mocked(RunWithCommands).mock.calls[0][1];
    expect(commands?.map((command) => command.name)).toEqual([
      'init',
      'start',
      'stop',
      'logs',
      'scout',
      'clear-index',
      'dataplex',
      'run',
      'list',
      'labels',
      'doctor',
      'env',
      'ci-map',
      'compare',
      'transcript',
    ]);
  });
});
