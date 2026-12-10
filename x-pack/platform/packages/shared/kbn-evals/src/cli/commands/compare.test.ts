/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import Fs from 'fs';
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
  }) as unknown as EvaluationScoreDocument;

describe('compareCmd', () => {
  const originalEnv = {
    spaceIds: process.env.EVAL_SPACE_IDS,
    kbnUrl: process.env.EVAL_KBN_URL,
  };
  const getExperimentScores = jest.fn();
  let log: ToolingLog;
  let stderr: jest.SpyInstance;
  let stdout: jest.SpyInstance;

  const restore = (name: 'EVAL_SPACE_IDS' | 'EVAL_KBN_URL', value: string | undefined) => {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  };

  const run = (argv: string[]) => {
    const flags = getFlags(argv, compareCmd.flags);
    const flagsReader = new FlagsReader(flags);
    return compareCmd.run({ log, flags, flagsReader } as never);
  };

  const printed = () => stdout.mock.calls.map(([chunk]) => String(chunk)).join('');

  // Each line the stderr log writes is `<level tag> <message>\n`, so an assertion names both.
  const progressLines = () =>
    stderr.mock.calls
      .map(([chunk]) =>
        String(chunk)
          .replace(/\x1b\[[0-9;]*m/g, '')
          .trimEnd()
      )
      .filter((line) => line !== '');
  const infoLine = (message: string) => ` info ${message}`;
  const warnLine = (message: string) => ` warn ${message}`;

  beforeEach(() => {
    delete process.env.EVAL_SPACE_IDS;
    delete process.env.EVAL_KBN_URL;
    log = new ToolingLog();
    stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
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

    expect(createEvalsClientFromEnv).toHaveBeenCalledWith(expect.any(ToolingLog), undefined);
    // Both experiments are read with no suite filter in direct mode.
    expect(getExperimentScores).toHaveBeenCalledWith('exp-target', undefined, {
      requireComplete: false,
    });
    expect(getExperimentScores).toHaveBeenCalledWith('exp-baseline', undefined, {
      requireComplete: false,
    });

    const markdown = printed();
    expect(markdown).toContain('exp-target');
    expect(markdown).toContain('exp-baseline');
    // The paired comparison ran for real: both examples were paired.
    expect(progressLines()).toContainEqual(
      expect.stringMatching(/^ info Built 2 pairs with repetition policy "mean"/)
    );
  });

  it('refuses a --format other than terminal or markdown before reading any scores', async () => {
    await expect(run(['exp-target', 'exp-baseline', '--format', 'json'])).rejects.toThrow(
      '--format must be "terminal" or "markdown".'
    );

    expect(createEvalsClientFromEnv).not.toHaveBeenCalled();
  });

  it('keeps stdout to the markdown report alone and sends progress and warnings to stderr', async () => {
    // A Kibana URL that is not a URL makes the command warn while it builds the report.
    process.env.EVAL_KBN_URL = 'not a url';

    await run(['exp-target', 'exp-baseline', '--format', 'markdown']);

    // stdout: the report and nothing else, in a single write.
    expect(stdout).toHaveBeenCalledTimes(1);
    const report = printed();
    expect(report).toContain('exp-target');
    expect(report).toContain('exp-baseline');
    expect(report.endsWith('\n')).toBe(true);
    expect(report).not.toContain('overlapping dataset');
    expect(report).not.toContain('Built 2 pairs');
    expect(report).not.toContain('Invalid Kibana URL');

    // stderr: the progress lines and the warning, each at its own level.
    expect(progressLines()).toEqual([
      infoLine('Found 1 overlapping dataset(s).'),
      infoLine('Built 2 pairs with repetition policy "mean" (skipped 0 unpaired, 0 null scores).'),
      warnLine('Invalid Kibana URL for compare page link.'),
    ]);
  });

  // The evals client methods the baseline and build lookups use; a method left out rejects.
  const clientWith = (methods: Record<string, unknown>) =>
    (createEvalsClientFromEnv as jest.Mock).mockResolvedValue({
      getExperimentScores,
      ...methods,
    });
  const freshBaseline = {
    executionId: 'baseline-full::suite::model-x',
    timestamp: new Date().toISOString(),
    gitCommitSha: null,
    gitBranch: 'main',
  };

  it('appends the markdown report to --output instead of stdout and says where', async () => {
    const appendFileSync = jest.spyOn(Fs, 'appendFileSync').mockImplementation(() => undefined);

    await run(['exp-target', 'exp-baseline', '--format', 'markdown', '--output', 'report.md']);

    expect(appendFileSync.mock.calls[0][0]).toBe('report.md');
    expect(stdout).not.toHaveBeenCalled();
    expect(progressLines()).toContain(infoLine('Markdown report appended to report.md'));
  });

  it('resolves base build ids given with --suite and keeps an unresolvable one raw', async () => {
    clientWith({
      findLatestExperimentForBuild: jest.fn(async ({ baseExecutionId }) =>
        baseExecutionId === 'bk-target' ? { executionId: 'bk-target::suite::model-x' } : undefined
      ),
      findLatestBaselineExperiment: jest.fn(async () => undefined),
    });

    await run(['bk-target', 'bk-baseline', '--suite', 'suite']);

    expect(progressLines()).toContain(
      infoLine('Resolved experiment bk-target → bk-target::suite::model-x')
    );
    expect(progressLines()).toContain(
      warnLine('Could not resolve experiment for base ID "bk-baseline"; using raw ID.')
    );
    expect(getExperimentScores).toHaveBeenCalledWith(
      'bk-target::suite::model-x',
      expect.objectContaining({ suiteId: 'suite' }),
      { requireComplete: false }
    );
  });

  it('resolves the PR build id and compares against the latest baseline of a branch', async () => {
    clientWith({
      findLatestExperimentForBuild: jest.fn(async () => ({ executionId: 'pr-1::suite::model-x' })),
      findLatestBaselineExperiment: jest.fn(async () => freshBaseline),
    });

    await run(['pr-1', '--baseline-branch', 'main', '--suite', 'suite', '--format', 'markdown']);

    expect(progressLines()).toEqual(
      expect.arrayContaining([
        infoLine('Resolved PR experiment: pr-1 → pr-1::suite::model-x'),
        infoLine(
          'Looking up latest baseline experiment for suite "suite" on branch "main" (model: model-x)...'
        ),
        infoLine('Found baseline experiment: baseline-full::suite::model-x'),
      ])
    );
    expect(printed()).toContain('baseline-full::suite::model-x');
  });

  it('keeps an unresolvable PR build id raw and warns when the branch has no baseline', async () => {
    clientWith({
      findLatestExperimentForBuild: jest.fn(async () => undefined),
      findLatestBaselineExperiment: jest.fn(async () => undefined),
    });

    await run(['pr-1', '--baseline-branch', 'main', '--suite', 'suite']);

    expect(progressLines()).toEqual(
      expect.arrayContaining([
        warnLine('Could not resolve base ID "pr-1"; using raw ID.'),
        infoLine('Looking up latest baseline experiment for suite "suite" on branch "main"...'),
        warnLine(
          'No baseline experiment found for suite suite on branch main. Nothing to compare.'
        ),
      ])
    );
    expect(getExperimentScores).not.toHaveBeenCalled();
  });

  it('writes the regression gate verdict to stderr and to --verdict-output', async () => {
    const writeFileSync = jest.spyOn(Fs, 'writeFileSync').mockImplementation(() => undefined);
    // Every positional resolves to its own experiment, so the gate compares two different ones.
    // The baseline's lookup is also where its age comes from, so it carries a fresh timestamp.
    clientWith({
      findLatestExperimentForBuild: jest.fn(async ({ baseExecutionId }) => ({
        executionId: baseExecutionId.includes('::')
          ? baseExecutionId
          : `${baseExecutionId}::suite::model-x`,
        timestamp: freshBaseline.timestamp,
        gitCommitSha: null,
        gitBranch: 'main',
      })),
    });

    await run([
      'exp-target',
      'exp-baseline',
      '--suite',
      'suite',
      '--gate-dataset',
      'Alert triage',
      '--gate-evaluator',
      'Factuality',
      '--gate-min-drop',
      '0.05',
      '--gate-alpha',
      '0.05',
      '--gate-max-baseline-age-days',
      '30',
      '--verdict-output',
      'verdict.json',
    ]);

    expect(getExperimentScores.mock.calls.map((call) => call[0])).toEqual([
      'exp-target::suite::model-x',
      'exp-baseline::suite::model-x',
    ]);
    // Two paired examples are below the gate's minimum, which it reports as inconclusive.
    expect(progressLines()).toContain(
      infoLine('Regression gate: inconclusive (only 2 paired examples)')
    );
    expect(JSON.parse(String(writeFileSync.mock.calls[0][1]))).toEqual({
      state: 'inconclusive',
      summary: 'only 2 paired examples',
    });
    expect(stdout).not.toHaveBeenCalledWith(expect.stringContaining('Regression gate'));
  });

  it('warns about the slices left out of a median comparison', async () => {
    // Latency scores are counts, outside [0, 1]: only that slice is left out of the medians.
    getExperimentScores.mockImplementation(async (experimentId: string) => {
      const target = experimentId === 'exp-target';
      const latency = target ? 12 : 9;
      return [
        score(experimentId, 'ex-1', target ? 0.9 : 0.4),
        { ...score(experimentId, 'ex-1', latency), evaluator: { name: 'Latency', score: latency } },
      ];
    });

    await run(['exp-target', 'exp-baseline', '--repetition-policy', 'median']);

    expect(progressLines()).toContain(
      warnLine('Left out of the median comparison (score outside [0, 1]): Alert triage / Latency.')
    );
  });
});
