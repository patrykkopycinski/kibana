/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { FlagsReader, getFlags } from '@kbn/dev-cli-runner';
import { ToolingLog } from '@kbn/tooling-log';
import type { EvaluationScoreDocument } from '@kbn/evals-common';
import { compareCmd } from './compare';
import { createEvalsClientFromEnv } from '../run_helpers';

jest.mock('../run_helpers', () => ({
  ...jest.requireActual('../run_helpers'),
  createEvalsClientFromEnv: jest.fn(),
}));

const score = (experimentId: string, exampleId: string, value: number): EvaluationScoreDocument =>
  ({
    '@timestamp': '2026-05-01T11:00:00.000Z',
    experiment_id: experimentId,
    example: {
      id: exampleId,
      index: Number(exampleId.replace(/\D/g, '')) || 0,
      input: { question: `preview of ${exampleId}` },
      dataset: { id: 'ds-1', name: 'Alert triage' },
    },
    task: {
      trace_id: undefined,
      repetition_index: 0,
      model: { id: 'model-x', family: 'x', provider: 'p' },
    },
    evaluator: { name: 'Factuality', score: value },
    metadata: { execution_id: experimentId, suite_id: 'suite', total_repetitions: 1 },
  } as unknown as EvaluationScoreDocument);

describe('compareCmd', () => {
  const originalEnv = {
    spaceIds: process.env.EVAL_SPACE_IDS,
    kbnUrl: process.env.EVAL_KBN_URL,
  };
  const getExperimentScores = jest.fn();
  let log: ToolingLog;
  let stdout: jest.SpyInstance;

  const restore = (name: 'EVAL_SPACE_IDS' | 'EVAL_KBN_URL', value: string | undefined) => {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  };

  const run = (argv: string[]) => {
    const flagsReader = new FlagsReader(getFlags(argv, compareCmd.flags));
    return compareCmd.run({ log, flagsReader } as never);
  };

  const printed = () => stdout.mock.calls.map(([chunk]) => String(chunk)).join('');

  beforeEach(() => {
    delete process.env.EVAL_SPACE_IDS;
    delete process.env.EVAL_KBN_URL;
    log = new ToolingLog();
    jest.spyOn(log, 'info').mockImplementation(() => true);
    jest.spyOn(log, 'warning').mockImplementation(() => true);
    stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);

    getExperimentScores
      .mockReset()
      .mockImplementation(async (experimentId: string) => [
        score(experimentId, 'ex-1', experimentId === 'exp-target' ? 0.9 : 0.4),
        score(experimentId, 'ex-2', experimentId === 'exp-target' ? 0.8 : 0.6),
      ]);
    (createEvalsClientFromEnv as jest.Mock).mockReset().mockResolvedValue({
      getExperimentScores,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    restore('EVAL_SPACE_IDS', originalEnv.spaceIds);
    restore('EVAL_KBN_URL', originalEnv.kbnUrl);
  });

  it('is registered under its name with the gate flags the regression gate needs', () => {
    expect(compareCmd.name).toBe('compare');
    // Every --gate-* flag the help text names must also be a declared string flag, or the CLI
    // rejects it before the gate config is validated.
    expect(compareCmd.flags).toBeDefined();
    expect(compareCmd.flags?.string).toEqual(
      expect.arrayContaining([
        'baseline-branch',
        'suite',
        'format',
        'gate-dataset',
        'gate-evaluator',
        'gate-min-drop',
        'gate-alpha',
        'gate-max-baseline-age-days',
        'verdict-output',
      ])
    );
    expect(typeof compareCmd.run).toBe('function');
  });

  it('compares two experiment ids directly and prints a markdown report', async () => {
    await run(['exp-target', 'exp-baseline', '--format', 'markdown']);

    expect(createEvalsClientFromEnv).toHaveBeenCalledWith(log, undefined);
    // Both experiments are read with no suite filter in direct mode.
    expect(getExperimentScores).toHaveBeenCalledWith('exp-target', undefined);
    expect(getExperimentScores).toHaveBeenCalledWith('exp-baseline', undefined);

    const markdown = printed();
    expect(markdown).toContain('exp-target');
    expect(markdown).toContain('exp-baseline');
    // The paired comparison ran for real: both examples were paired.
    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining('Built 2 pairs with repetition policy "mean"')
    );
  });

  it('refuses a --format other than terminal or markdown before reading any scores', async () => {
    await expect(run(['exp-target', 'exp-baseline', '--format', 'json'])).rejects.toThrow(
      '--format must be "terminal" or "markdown".'
    );

    expect(createEvalsClientFromEnv).not.toHaveBeenCalled();
  });
});
