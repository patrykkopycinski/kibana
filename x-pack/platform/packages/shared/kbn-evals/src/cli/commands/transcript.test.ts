/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import Fs from 'fs';
import Os from 'os';
import Path from 'path';
import { FlagsReader, getFlags } from '@kbn/dev-cli-runner';
import { ToolingLog } from '@kbn/tooling-log';
import type { EvaluationScoreDocument } from '@kbn/evals-common';
import { transcriptCmd } from './transcript';
import { createEvalsClientFromEnv } from '../run_helpers';

jest.mock('../run_helpers', () => ({
  ...jest.requireActual('../run_helpers'),
  createEvalsClientFromEnv: jest.fn(),
}));

const score = (
  experimentId: string,
  exampleId: string,
  value: number,
  traceId?: string
): EvaluationScoreDocument =>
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
      trace_id: traceId,
      repetition_index: 0,
      model: { id: 'model-x', family: 'x', provider: 'p' },
    },
    evaluator: { name: 'Factuality', score: value },
    metadata: { execution_id: experimentId, suite_id: 'suite', total_repetitions: 1 },
  } as unknown as EvaluationScoreDocument);

const storedDetails = (answer: string) => ({
  example: { input: { question: 'Full question?' } },
  task: { output: { steps: [], messages: [{ message: 'Full question?' }, { message: answer }] } },
});

describe('transcriptCmd', () => {
  const getExperimentScoresWithTotal = jest.fn();
  const getExperimentExampleDetails = jest.fn();
  const getTrace = jest.fn();
  const fetchDatasetById = jest.fn();
  const findLatestExperimentForBuild = jest.fn();

  let log: ToolingLog;
  let stderr: jest.SpyInstance;
  let stdout: jest.SpyInstance;
  let tmpDir: string;
  const originalSpaceIds = process.env.EVAL_SPACE_IDS;

  const run = (argv: string[]) => {
    const flags = getFlags(argv, transcriptCmd.flags);
    const flagsReader = new FlagsReader(flags);
    return transcriptCmd.run({ log, flags, flagsReader } as never);
  };

  /** The message `run` rejects with; the test fails if it resolves instead. */
  const failureOf = async (argv: string[]): Promise<string> => {
    const failure: unknown = await Promise.resolve(run(argv)).then(
      () => undefined,
      (error: Error) => error
    );
    if (!(failure instanceof Error)) throw new Error('run resolved instead of rejecting');
    return failure.message;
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
    tmpDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'transcript-command-test-'));
    log = new ToolingLog();
    stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);

    getExperimentScoresWithTotal.mockReset().mockImplementation(async (experimentId: string) => ({
      scores: [
        score(experimentId, 'ex-1', experimentId === 'exp-a' ? 1 : 0.2),
        score(experimentId, 'ex-2', 0.5),
      ],
      total: 2,
      capped: false,
    }));
    getExperimentExampleDetails
      .mockReset()
      .mockImplementation(async (experimentId: string) =>
        storedDetails(`answer from ${experimentId}`)
      );
    getTrace.mockReset().mockResolvedValue({ trace_id: 't', total_spans: 0, spans: [] });
    fetchDatasetById.mockReset().mockResolvedValue(null);
    findLatestExperimentForBuild.mockReset().mockResolvedValue(undefined);
    jest
      .mocked(createEvalsClientFromEnv)
      .mockReset()
      .mockResolvedValue({
        getExperimentScoresWithTotal,
        getExperimentExampleDetails,
        getTrace,
        fetchDatasetById,
        findLatestExperimentForBuild,
      } as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    Fs.rmSync(tmpDir, { recursive: true, force: true });
    if (originalSpaceIds === undefined) {
      delete process.env.EVAL_SPACE_IDS;
    } else {
      process.env.EVAL_SPACE_IDS = originalSpaceIds;
    }
  });

  describe('flag validation', () => {
    it('rejects a format other than md or html before touching Kibana', async () => {
      await expect(run(['exp-a', 'exp-b', '--format', 'pdf'])).rejects.toThrow(
        '--format must be "md" or "html".'
      );
      expect(createEvalsClientFromEnv).not.toHaveBeenCalled();
    });

    it('needs at least two experiment ids', async () => {
      await expect(run(['exp-a'])).rejects.toThrow('At least two experiment IDs are required');
      expect(createEvalsClientFromEnv).not.toHaveBeenCalled();
    });

    it('passes --space-ids to the client, falling back to EVAL_SPACE_IDS', async () => {
      await run(['exp-a', 'exp-b', '--space-ids', 'team-a']);
      expect(createEvalsClientFromEnv).toHaveBeenLastCalledWith(expect.any(ToolingLog), ['team-a']);

      process.env.EVAL_SPACE_IDS = 'team-b';
      await run(['exp-a', 'exp-b']);
      expect(createEvalsClientFromEnv).toHaveBeenLastCalledWith(expect.any(ToolingLog), ['team-b']);
    });
  });

  describe('output', () => {
    it('prints a markdown report with each experiment answer to stdout by default', async () => {
      await run(['exp-a', 'exp-b']);

      const report = printed();
      expect(report).toContain('answer from exp-a');
      expect(report).toContain('answer from exp-b');
      expect(getExperimentScoresWithTotal).toHaveBeenCalledWith('exp-a', undefined);
      expect(getExperimentExampleDetails).toHaveBeenCalledWith(
        'exp-a',
        'ds-1',
        'ex-1',
        0,
        { retries: 0 }
      );
    });

    it('renders html with --format html', async () => {
      await run(['exp-a', 'exp-b', '--format', 'html']);

      expect(printed()).toMatch(/<html|<!doctype html/i);
    });

    it('writes to --output instead of stdout and says where', async () => {
      const outputPath = Path.join(tmpDir, 'report.md');

      await run(['exp-a', 'exp-b', '--output', outputPath]);

      expect(Fs.readFileSync(outputPath, 'utf8')).toContain('answer from exp-a');
      expect(stdout).not.toHaveBeenCalled();
      expect(progressLines()).toContain(infoLine(`Transcript report written to ${outputPath}`));
    });
  });

  describe('--suite', () => {
    it('resolves a base build id to the full execution id and scopes the score and detail reads', async () => {
      findLatestExperimentForBuild.mockResolvedValue({ executionId: 'bk-1::suite::model-x' });

      await run(['bk-1', 'exp-b::already::full', '--suite', 'suite']);

      expect(findLatestExperimentForBuild).toHaveBeenCalledTimes(1);
      expect(findLatestExperimentForBuild).toHaveBeenCalledWith({
        suiteId: 'suite',
        baseExecutionId: 'bk-1',
      });
      expect(progressLines()).toContain(
        infoLine('Resolved experiment bk-1 → bk-1::suite::model-x')
      );
      expect(getExperimentScoresWithTotal).toHaveBeenCalledWith('bk-1::suite::model-x', {
        suiteId: 'suite',
        executionId: 'bk-1::suite::model-x',
      });
      expect(getExperimentScoresWithTotal).toHaveBeenCalledWith('exp-b::already::full', {
        suiteId: 'suite',
        executionId: 'exp-b::already::full',
      });
      expect(getExperimentExampleDetails).toHaveBeenCalledWith(
        'bk-1::suite::model-x',
        'ds-1',
        'ex-1',
        0,
        { executionId: 'bk-1::suite::model-x', retries: 0 }
      );
    });

    it('warns and keeps the raw id when a base build id resolves to nothing', async () => {
      await run(['bk-1', 'bk-2', '--suite', 'suite']);

      expect(progressLines()).toContain(
        warnLine('Could not resolve experiment for base ID "bk-1"; using raw ID.')
      );
      expect(getExperimentScoresWithTotal).toHaveBeenCalledWith('bk-1', expect.any(Object));
    });
  });

  it('fails when an experiment has no scores', async () => {
    getExperimentScoresWithTotal.mockImplementation(async (experimentId: string) => ({
      scores: experimentId === 'exp-b' ? [] : [score(experimentId, 'ex-1', 1)],
      total: 0,
      capped: false,
    }));

    await expect(run(['exp-a', 'exp-b'])).rejects.toThrow(
      'No scores found for experiment ID: exp-b'
    );
  });

  describe('degraded reads', () => {
    it('falls back to traces and warns when stored output cannot be read', async () => {
      getExperimentExampleDetails.mockRejectedValue(
        Object.assign(new Error('not found'), { response: { status: 404 } })
      );

      await run(['exp-a', 'exp-b']);

      expect(getExperimentExampleDetails).toHaveBeenCalledTimes(4);
      expect(progressLines()).toContain(
        warnLine(
          'Could not read stored output for 4 repetition(s) (first failure: 404 not found); falling back to traces.'
        )
      );
      expect(printed()).not.toContain('answer from exp-a');
    });

    it('retries one transient failure after a short wait', async () => {
      jest.useFakeTimers();
      let failed = false;
      getExperimentExampleDetails.mockImplementation(async (experimentId: string) => {
        if (!failed) {
          failed = true;
          throw Object.assign(new Error('Too Many Requests'), { response: { status: 429 } });
        }
        return storedDetails(`answer from ${experimentId}`);
      });

      const done = run(['exp-a', 'exp-b']);
      await jest.advanceTimersByTimeAsync(1000);
      await done;

      expect(getExperimentExampleDetails).toHaveBeenCalledTimes(5);
      expect(
        progressLines().filter((line) => line.includes('Could not read stored output'))
      ).toEqual([]);
    });

    it('waits for the retry-after the server names instead of the default delay', async () => {
      jest.useFakeTimers();
      let failed = false;
      getExperimentExampleDetails.mockImplementation(async (experimentId: string) => {
        if (!failed) {
          failed = true;
          // The message shape `parseRetryAfterMsFromMessage` reads: the server asks for 3 seconds.
          throw Object.assign(new Error('Too Many Requests, retry after 3 seconds'), {
            response: { status: 429 },
          });
        }
        return storedDetails(`answer from ${experimentId}`);
      });

      const done = run(['exp-a', 'exp-b']);
      // The default delay would have elapsed by now; the server's has not.
      await jest.advanceTimersByTimeAsync(1000);
      expect(getExperimentExampleDetails).toHaveBeenCalledTimes(4);
      await jest.advanceTimersByTimeAsync(2000);
      await done;

      expect(getExperimentExampleDetails).toHaveBeenCalledTimes(5);
      expect(
        progressLines().filter((line) => line.includes('Could not read stored output'))
      ).toEqual([]);
    });

    it('does not wait longer than a few seconds when the server asks for an hour', async () => {
      jest.useFakeTimers();
      let failed = false;
      getExperimentExampleDetails.mockImplementation(async (experimentId: string) => {
        if (!failed) {
          failed = true;
          // A hostile or buggy server: honoured in full, this one read would hold its slot for an hour.
          throw Object.assign(new Error('Too Many Requests, retry after 3600 seconds'), {
            response: { status: 429 },
          });
        }
        return storedDetails(`answer from ${experimentId}`);
      });

      const done = run(['exp-a', 'exp-b']);
      await jest.advanceTimersByTimeAsync(1000);
      expect(getExperimentExampleDetails).toHaveBeenCalledTimes(4);
      // Still waiting at the 4-second mark; retried by the 5-second ceiling.
      await jest.advanceTimersByTimeAsync(3000);
      expect(getExperimentExampleDetails).toHaveBeenCalledTimes(4);
      await jest.advanceTimersByTimeAsync(1000);
      expect(getExperimentExampleDetails).toHaveBeenCalledTimes(5);
      await done;
      expect(
        progressLines().filter((line) => line.includes('Could not read stored output'))
      ).toEqual([]);
    });

    it('does not retry a deterministic failure', async () => {
      getExperimentExampleDetails.mockImplementation(async (experimentId: string) => {
        if (experimentId === 'exp-a') {
          throw Object.assign(new Error('Not Found'), { response: { status: 404 } });
        }
        return storedDetails('ok');
      });

      await run(['exp-a', 'exp-b']);

      expect(getExperimentExampleDetails).toHaveBeenCalledTimes(4);
      expect(progressLines()).toContain(
        warnLine(
          'Could not read stored output for 2 repetition(s) (first failure: 404 Not Found); falling back to traces.'
        )
      );
    });

    it('reads each trace once and marks unreadable ones as unavailable', async () => {
      getExperimentScoresWithTotal.mockImplementation(async (experimentId: string) => ({
        scores: [score(experimentId, 'ex-1', 1, 'trace-shared'), score(experimentId, 'ex-2', 1)],
        total: 2,
        capped: false,
      }));
      getTrace.mockRejectedValue(
        Object.assign(new Error('Not Found'), { response: { status: 404 } })
      );

      await run(['exp-a', 'exp-b']);

      expect(getTrace).toHaveBeenCalledTimes(1);
      expect(getTrace).toHaveBeenCalledWith('trace-shared');
      expect(progressLines()).toContain(infoLine('Reading 1 trace(s)...'));
      expect(progressLines()).toContain(
        warnLine(
          'Could not read 1 trace(s) (first failure: 404 Not Found); they are shown as unavailable.'
        )
      );
    });

    it('fails on a trace read that got no HTTP status, naming the message alone', async () => {
      getExperimentScoresWithTotal.mockImplementation(async (experimentId: string) => ({
        scores: [score(experimentId, 'ex-1', 1, `trace-${experimentId}`)],
        total: 1,
        capped: false,
      }));
      getTrace.mockImplementation(async () => {
        // Not a transient signature, so no retry wait: this test is about the message alone.
        throw new Error('Unexpected token < in JSON at position 0');
      });

      const message = await failureOf(['exp-a', 'exp-b']);

      // No status means no response was understood, which is indistinguishable from a refused
      // connection: fatal, and the message is reported without a status prefix.
      expect(message).toContain(
        'trace trace-exp-a (no HTTP status: Unexpected token < in JSON at position 0)'
      );
      expect(message).toContain('2 of 2 trace read(s) failed');
      expect(stdout).not.toHaveBeenCalled();
    });

    it('names the failure first in read order, not the one that settled first or last', async () => {
      // Three degraded failures, made to settle in an order that shares no end with their read
      // order. A 404 is the only failure that degrades a stored-output read, so all three carry
      // it, and each has a message of its own. Reads are entered in read order, one experiment at
      // a time; the first two failing reads are held open, and the third fails at once and settles
      // first. The first is then released and settles second, and the second is released last and
      // settles third. Read order: first, second, third. Settle order: third, first, second. So
      // "first settled" names the third and "last settled" names the second; only "first in read
      // order" names the first. A failure with no status, any other client error, a 5xx or a 429
      // that outlasts its retry ends the command instead.
      // This needs the command to run at least three reads at a time: the third is entered while
      // the first two are held. `settled` below is checked before anything is released, so a lower
      // limit fails here with that message instead of quietly testing another order.
      // A held read: resolves `entered` when the read starts, then waits for `release()`.
      const hold = () => {
        let release!: () => void;
        let markEntered!: () => void;
        const entered = new Promise<void>((resolve) => {
          markEntered = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        return { entered, release, markEntered, gate };
      };
      const firstHeld = hold();
      const lastHeld = hold();
      const settled: string[] = [];
      const notFound = (what: string) =>
        Object.assign(new Error(`${what} output is missing`), { response: { status: 404 } });
      const settle = (order: string, error: Error): never => {
        settled.push(order);
        throw error;
      };
      getExperimentExampleDetails.mockImplementation(
        async (experimentId: string, _datasetId: string, exampleId: string) => {
          const key = `${experimentId}/${exampleId}`;
          if (key === 'exp-a/ex-1') {
            firstHeld.markEntered();
            await firstHeld.gate;
            return settle('first', notFound('first'));
          }
          if (key === 'exp-a/ex-2') {
            lastHeld.markEntered();
            await lastHeld.gate;
            return settle('second', notFound('second'));
          }
          if (key === 'exp-b/ex-1') {
            return settle('third', notFound('third'));
          }
          return storedDetails(`answer from ${experimentId}`);
        }
      );

      const done = Promise.resolve(run(['exp-a', 'exp-b'])).then(
        () => undefined,
        (error: Error) => error
      );
      // Both held reads are entered before either is released, so the third has settled first. It
      // must have: with fewer than three reads at a time it is still queued behind the held two.
      await Promise.all([firstHeld.entered, lastHeld.entered]);
      expect(settled).toEqual(['third']);
      // Releasing a held read lets its rejection reach the report within the microtasks of this
      // turn; a timer is not one of them, so the second release cannot overtake the first.
      firstHeld.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
      lastHeld.release();
      const failure = await done;

      // The premise of the assertion below, checked rather than assumed: the failures reached the
      // report in the opposite order from the one they were read in, with no shared end.
      expect(settled).toEqual(['third', 'first', 'second']);
      expect(failure).toBeUndefined();
      expect(progressLines()).toContain(
        warnLine(
          'Could not read stored output for 3 repetition(s) (first failure: 404 first output is missing); falling back to traces.'
        )
      );
      expect(printed()).toContain('answer from exp-b');
    });

    it('still warns and falls back to traces when a detail read is a 404', async () => {
      getExperimentExampleDetails.mockImplementation(
        async (experimentId: string, _datasetId: string, exampleId: string) => {
          if (exampleId === 'ex-1') {
            throw Object.assign(new Error('Not Found'), { response: { status: 404 } });
          }
          return storedDetails(`answer from ${experimentId}`);
        }
      );

      await run(['exp-a', 'exp-b']);

      expect(progressLines()).toContain(
        warnLine(
          'Could not read stored output for 2 repetition(s) (first failure: 404 Not Found); falling back to traces.'
        )
      );
      expect(stdout).toHaveBeenCalledTimes(1);
      expect(printed()).toContain('answer from exp-a');
    });

    it('falls back to traces for a 404 that the client reports as statusCode, as for any other 404', async () => {
      // The retry helper and the evals client read the status from `statusCode` too; the command
      // classifies it the same way, so a missing stored output stays a degraded cell.
      getExperimentExampleDetails.mockImplementation(
        async (experimentId: string, _datasetId: string, exampleId: string) => {
          if (exampleId === 'ex-1') {
            throw Object.assign(new Error('Not Found'), { statusCode: 404 });
          }
          return storedDetails(`answer from ${experimentId}`);
        }
      );

      await run(['exp-a', 'exp-b']);

      expect(progressLines()).toContain(
        warnLine(
          'Could not read stored output for 2 repetition(s) (first failure: 404 Not Found); falling back to traces.'
        )
      );
      expect(stdout).toHaveBeenCalledTimes(1);
    });

    describe('fatal read failures', () => {
      it('fails on a 401 reading stored output, before any trace or dataset read', async () => {
        // Every example carries a trace id, so the trace phase would read a trace if it ran.
        getExperimentScoresWithTotal.mockImplementation(async (experimentId: string) => ({
          scores: [
            score(
              experimentId,
              'ex-1',
              experimentId === 'exp-a' ? 1 : 0.2,
              `trace-${experimentId}-1`
            ),
            score(experimentId, 'ex-2', 0.5, `trace-${experimentId}-2`),
          ],
          total: 2,
          capped: false,
        }));
        getExperimentExampleDetails.mockImplementation(
          async (experimentId: string, _datasetId: string, exampleId: string) => {
            if (exampleId === 'ex-2') {
              throw Object.assign(new Error('Unauthorized'), { response: { status: 401 } });
            }
            return storedDetails(`answer from ${experimentId}`);
          }
        );

        const message = await failureOf(['exp-a', 'exp-b']);

        expect(message).toContain('stored output');
        expect(message).toContain('401');
        expect(message).toContain('exp-a example ex-2');
        expect(message).toContain('2 of 4 stored output read(s) failed');
        expect(getTrace).not.toHaveBeenCalled();
        expect(fetchDatasetById).not.toHaveBeenCalled();
        expect(stdout).not.toHaveBeenCalled();
        expect(process.exitCode).toBeUndefined();
      });

      it('fails on a rejection that is not an Error, naming what it was', async () => {
        // Nothing in the client rejects with a non-Error, but a rejection with no status and no
        // Error shape is the least understood failure there is: it ends the command like any
        // other read with no HTTP status, and the message still says what it was.
        getExperimentExampleDetails.mockImplementation(
          async (experimentId: string, _datasetId: string, exampleId: string) => {
            if (exampleId === 'ex-2' && experimentId === 'exp-b') {
              return Promise.reject('plain failure');
            }
            if (exampleId === 'ex-2') return Promise.reject({ code: 'no_error_class' });
            return storedDetails(`answer from ${experimentId}`);
          }
        );

        const message = await failureOf(['exp-a', 'exp-b']);

        expect(message).toContain('stored output for exp-a example ex-2 repetition 0');
        expect(message).toContain('(no HTTP status: {"code":"no_error_class"})');
        expect(message).not.toContain('[object Object]');
        expect(message).toContain('2 of 4 stored output read(s) failed');
        expect(message).not.toContain('undefined');
        expect(getTrace).not.toHaveBeenCalled();
        expect(stdout).not.toHaveBeenCalled();
      });

      it('fails on a rejection that cannot be serialized, naming what it was', async () => {
        // An object `JSON.stringify` throws on (a cycle is the common way) still has a message:
        // `String` of it. The reader is told it was an object and how it was named, which is all
        // that can be known about a rejection nobody constructed.
        const circular: Record<string, unknown> = { code: 'circular' };
        circular.self = circular;
        getExperimentExampleDetails.mockImplementation(
          async (experimentId: string, _datasetId: string, exampleId: string) => {
            if (exampleId === 'ex-2' && experimentId === 'exp-b') return Promise.reject(circular);
            return storedDetails(`answer from ${experimentId}`);
          }
        );

        const message = await failureOf(['exp-a', 'exp-b']);

        expect(message).toContain('stored output for exp-b example ex-2 repetition 0');
        expect(message).toContain('(no HTTP status: [object Object])');
        expect(message).not.toContain('undefined');
        expect(getTrace).not.toHaveBeenCalled();
        expect(stdout).not.toHaveBeenCalled();
      });

      it('fails on a rejection that is not an Error even when it carries an HTTP status', async () => {
        // The status reader looks at four properties. A rejected object with one of them is still
        // not an error anyone constructed: nothing vouches for that number, so it is no status.
        getExperimentExampleDetails.mockImplementation(
          async (experimentId: string, _datasetId: string, exampleId: string) => {
            if (exampleId === 'ex-2' && experimentId === 'exp-b') {
              return Promise.reject({ response: { status: 404 } });
            }
            return storedDetails(`answer from ${experimentId}`);
          }
        );

        const message = await failureOf(['exp-a', 'exp-b']);

        expect(message).toContain('stored output for exp-b example ex-2 repetition 0');
        expect(message).toContain('(no HTTP status: {"response":{"status":404}})');
        expect(stdout).not.toHaveBeenCalled();
      });

      it.each([
        ['undefined', undefined],
        ['a symbol', Symbol('no error class')],
        ['a function', () => undefined],
      ])('fails on a rejection that is %s, as one with no HTTP status', async (_label, value) => {
        // isRetryable runs before the failure is classified and turns the rejection into a
        // message: a value JSON cannot describe must not surface as its own TypeError there.
        getExperimentExampleDetails.mockImplementation(
          async (experimentId: string, _datasetId: string, exampleId: string) => {
            if (exampleId === 'ex-2' && experimentId === 'exp-b') return Promise.reject(value);
            return storedDetails(`answer from ${experimentId}`);
          }
        );

        const message = await failureOf(['exp-a', 'exp-b']);

        expect(message).toBe(
          'Could not read stored output for exp-b example ex-2 repetition 0 ' +
            `(no HTTP status: ${String(
              value
            )}). 1 of 4 stored output read(s) failed; no report was written.`
        );
        expect(stdout).not.toHaveBeenCalled();
      });

      it('fails on a 500 reading a trace', async () => {
        getExperimentScoresWithTotal.mockImplementation(async (experimentId: string) => ({
          scores: [score(experimentId, 'ex-1', 1, 'trace-a')],
          total: 1,
          capped: false,
        }));
        getTrace.mockRejectedValue(
          Object.assign(new Error('Internal Server Error'), { response: { status: 500 } })
        );

        const message = await failureOf(['exp-a', 'exp-b']);

        expect(message).toContain('trace trace-a (HTTP 500');
        expect(message).toContain('1 of 1 trace read(s) failed');
        expect(stdout).not.toHaveBeenCalled();
      });

      it('fails on a 429 that is still rate limiting after the one retry', async () => {
        // Every read is throttled twice: the server would not serve this command at all. One 429
        // that clears on retry is a degraded read (see the retry tests); one that persists would
        // otherwise print a report of "unavailable" cells and exit 0, like a 401 would.
        jest.useFakeTimers();
        // Scores carry trace ids, so a trace read would happen if the stop were not fatal.
        getExperimentScoresWithTotal.mockImplementation(async (experimentId: string) => ({
          scores: [
            score(experimentId, 'ex-1', 1, `trace-${experimentId}-1`),
            score(experimentId, 'ex-2', 0, `trace-${experimentId}-2`),
          ],
          total: 2,
          capped: false,
        }));
        getExperimentExampleDetails.mockRejectedValue(
          Object.assign(new Error('Too Many Requests'), { response: { status: 429 } })
        );

        // The handler is attached in the same tick the command starts, so the rejection is never
        // pending unhandled while the fake clock advances past the retry delay.
        const done = Promise.resolve(run(['exp-a', 'exp-b'])).then(
          () => undefined,
          (error: Error) => error
        );
        // The default retry delay, which the 429 message does not override.
        await jest.advanceTimersByTimeAsync(1000);
        const failure = await done;
        if (!(failure instanceof Error)) throw new Error('run resolved instead of rejecting');
        const message = failure.message;

        expect(message).toContain('stored output');
        expect(message).toContain('HTTP 429');
        expect(message).toContain('4 of 4 stored output read(s) failed');
        // Each read was retried once before the command gave up: a retry still happens first.
        expect(getExperimentExampleDetails).toHaveBeenCalledTimes(8);
        expect(getTrace).not.toHaveBeenCalled();
        expect(stdout).not.toHaveBeenCalled();
      });

      it('fails on a stored output read whose response failed validation, as one with no HTTP status', async () => {
        // A response the schema rejects arrives as an Error with no status: the command cannot
        // tell a malformed body from a refused connection, so it stops rather than report every
        // cell as "unavailable". The mock throws exactly what the client would.
        getExperimentExampleDetails.mockImplementation(
          async (experimentId: string, _datasetId: string, exampleId: string) => {
            if (exampleId === 'ex-2') {
              throw Object.assign(new Error('Invalid input: expected string, received number'), {
                name: 'ZodError',
              });
            }
            return storedDetails(`answer from ${experimentId}`);
          }
        );

        const message = await failureOf(['exp-a', 'exp-b']);

        expect(message).toContain('stored output');
        expect(message).toContain('no HTTP status');
        expect(message).toContain('expected string, received number');
        expect(message).toContain('2 of 4 stored output read(s) failed');
        expect(getTrace).not.toHaveBeenCalled();
        expect(stdout).not.toHaveBeenCalled();
      });

      it('fails on a network failure, saying there was no HTTP status', async () => {
        getExperimentExampleDetails.mockRejectedValue(
          Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
        );

        // A connection error has no HTTP status, which is fatal on the first read: no retry, no
        // delay. (Fake timers stay, so a later change that made this retry cannot spend a second.)
        jest.useFakeTimers();
        const done = failureOf(['exp-a', 'exp-b']);
        await jest.advanceTimersByTimeAsync(1000);
        const message = await done;

        expect(message).toContain('stored output');
        expect(message).toContain('no HTTP status');
        expect(message).toContain('ECONNREFUSED');
        expect(message).toContain('4 of 4 stored output read(s) failed');
        // One read per repetition: a retry would make this 8.
        expect(getExperimentExampleDetails).toHaveBeenCalledTimes(4);
        expect(stdout).not.toHaveBeenCalled();
      });

      it('fails on a forbidden dataset read', async () => {
        fetchDatasetById.mockRejectedValue(
          Object.assign(new Error('Forbidden'), { response: { status: 403 } })
        );

        const message = await failureOf(['exp-a', 'exp-b']);

        expect(message).toContain('dataset ds-1 (HTTP 403');
        expect(stdout).not.toHaveBeenCalled();
      });

      it('names the first fatal failure over an earlier degraded one', async () => {
        // Three examples: ex-2's 404 only degrades, ex-3's 401 ends the command. The error names
        // the fatal one in request order, whichever settled first.
        getExperimentScoresWithTotal.mockImplementation(async (experimentId: string) => ({
          scores: [
            score(experimentId, 'ex-1', 1),
            score(experimentId, 'ex-2', 0.5),
            score(experimentId, 'ex-3', 0.5),
          ],
          total: 3,
          capped: false,
        }));
        getExperimentExampleDetails.mockImplementation(
          async (experimentId: string, _datasetId: string, exampleId: string) => {
            if (exampleId === 'ex-2') {
              throw Object.assign(new Error('Not Found'), { response: { status: 404 } });
            }
            if (exampleId === 'ex-3') {
              throw Object.assign(new Error('Unauthorized'), { response: { status: 401 } });
            }
            return storedDetails(`answer from ${experimentId}`);
          }
        );

        const message = await failureOf(['exp-a', 'exp-b']);

        expect(message).toContain(
          'stored output for exp-a example ex-3 repetition 0 (HTTP 401: Unauthorized)'
        );
        expect(message).toContain('4 of 6 stored output read(s) failed');
        expect(getTrace).not.toHaveBeenCalled();
        expect(fetchDatasetById).not.toHaveBeenCalled();
      });

      it('fails on a stored output read the server rejects, as it does on a 401, not only on a 404', async () => {
        // Only a 404 says that this one stored output does not exist. A 400, a 422 or any other
        // client error rejects the request itself, so it rejects every repetition the same way,
        // and degrading it would write a report in which every cell is unavailable.
        getExperimentScoresWithTotal.mockImplementation(async (experimentId: string) => ({
          scores: [
            score(experimentId, 'ex-1', 1),
            score(experimentId, 'ex-2', 0.5),
            score(experimentId, 'ex-3', 0.5),
          ],
          total: 3,
          capped: false,
        }));
        getExperimentExampleDetails.mockImplementation(
          async (experimentId: string, _datasetId: string, exampleId: string) => {
            if (exampleId === 'ex-2') {
              throw Object.assign(new Error('Not Found'), { response: { status: 404 } });
            }
            if (exampleId === 'ex-3') {
              throw Object.assign(new Error('Unprocessable Entity'), {
                response: { status: 422 },
              });
            }
            return storedDetails(`answer from ${experimentId}`);
          }
        );

        const message = await failureOf(['exp-a', 'exp-b']);

        expect(message).toContain(
          'stored output for exp-a example ex-3 repetition 0 (HTTP 422: Unprocessable Entity)'
        );
        expect(message).toContain('4 of 6 stored output read(s) failed');
        expect(getTrace).not.toHaveBeenCalled();
        expect(fetchDatasetById).not.toHaveBeenCalled();
      });
    });

    it('stores a null output when the run produced none, and still reads the question from the detail', async () => {
      getExperimentExampleDetails.mockImplementation(async () => ({
        example: { input: null },
        task: { output: null },
      }));

      await run(['exp-a', 'exp-b']);

      expect(
        progressLines().filter((line) => line.includes('Could not read stored output'))
      ).toEqual([]);
      // A null input and output are read details, not failures: with nothing stored the report
      // falls back to the scores API's `preview of ex-1` for the question.
      expect(printed()).toContain('preview of ex-1');
      // With no stored answer and no trace id, the answer and tools are unavailable.
      expect(printed()).toContain('| Answer | unavailable | unavailable |');
      expect(printed()).toContain('| Tools | unavailable | unavailable |');
      expect(printed()).toContain(
        '| Tokens (all models) | unavailable (no trace id) | unavailable (no trace id) |'
      );
    });

    it('warns when a trace has no chat span for the model it was scored under', async () => {
      getExperimentScoresWithTotal.mockImplementation(async (experimentId: string) => ({
        scores: [score(experimentId, 'ex-1', 1, `trace-${experimentId}`)],
        total: 1,
        capped: false,
      }));
      getTrace.mockResolvedValue({
        trace_id: 't',
        total_spans: 1,
        duration_ms: 100,
        spans: [
          {
            name: 'chat some-other-model',
            span_id: 's1',
            start_time: '2026-09-05T19:30:58.391Z',
            duration_ms: 10,
            attributes: {},
          },
        ],
      });

      await run(['exp-a', 'exp-b']);

      expect(progressLines()).toContain(
        warnLine(
          '2 trace(s) have no chat span for the model they were scored under; their answers come from the stored task output where present, and are unavailable otherwise.'
        )
      );
      // The trace is only the fallback for answers: the stored output still shows.
      expect(printed()).toContain('answer from exp-a');
      expect(printed()).toContain('answer from exp-b');
    });

    it('treats a trace that was read but has no spans as unavailable, not as a mismatch', async () => {
      getExperimentScoresWithTotal.mockImplementation(async (experimentId: string) => ({
        scores: [score(experimentId, 'ex-1', 1, `trace-${experimentId}`)],
        total: 1,
        capped: false,
      }));
      // The default getTrace mock: a readable trace with zero spans.

      await run(['exp-a', 'exp-b']);

      expect(getTrace).toHaveBeenCalledTimes(2);
      expect(
        progressLines().filter((line) =>
          line.includes('have no chat span for the model they were scored under')
        )
      ).toEqual([]);
      expect(progressLines().filter((line) => line.includes('Could not read'))).toEqual([]);
      expect(printed()).toContain('unavailable (trace has no spans or could not be read)');
    });

    it('shows the tool trail of a readable trace when stored output is unavailable', async () => {
      getExperimentExampleDetails.mockRejectedValue(
        Object.assign(new Error('not found'), { response: { status: 404 } })
      );
      getExperimentScoresWithTotal.mockImplementation(async (experimentId: string) => ({
        scores: [
          score(experimentId, 'ex-1', experimentId === 'exp-a' ? 1 : 0, `trace-${experimentId}`),
        ],
        total: 1,
        capped: false,
      }));
      getTrace.mockResolvedValue({
        trace_id: 't',
        total_spans: 2,
        duration_ms: 100,
        spans: [
          {
            name: 'execute_tool platform.core.search',
            span_id: 's1',
            start_time: '2026-09-05T19:30:58.391Z',
            duration_ms: 10,
            attributes: {},
          },
        ],
      });

      await run(['exp-a', 'exp-b']);

      expect(getTrace).toHaveBeenCalledTimes(2);
      expect(printed()).toContain('platform.core.search');
    });
  });

  describe('expected answers from the dataset', () => {
    it('reads each dataset once and includes its expected output', async () => {
      fetchDatasetById.mockResolvedValue({
        id: 'ds-1',
        name: 'Alert triage',
        examples: [
          { input: { question: 'Full question?' }, output: { expected: 'the gold answer' } },
        ],
      });

      await run(['exp-a', 'exp-b']);

      expect(fetchDatasetById).toHaveBeenCalledTimes(1);
      expect(fetchDatasetById).toHaveBeenCalledWith('ds-1');
      expect(printed()).toContain('the gold answer');
    });

    it('warns and omits expected answers when a dataset cannot be read', async () => {
      fetchDatasetById.mockRejectedValue(
        Object.assign(new Error('boom'), { response: { status: 400 } })
      );

      await run(['exp-a', 'exp-b']);

      expect(progressLines()).toContain(
        warnLine('Could not read dataset ds-1 (400 boom); its expected answers are omitted.')
      );
      expect(stdout).toHaveBeenCalled();
    });

    it('fails on a dataset read that fails with a server error, naming the status', async () => {
      fetchDatasetById.mockRejectedValue(
        Object.assign(new Error('Internal Server Error'), { response: { status: 500 } })
      );

      const message = await failureOf(['exp-a', 'exp-b']);

      expect(message).toContain('dataset ds-1 (HTTP 500: Internal Server Error)');
      expect(stdout).not.toHaveBeenCalled();
    });

    it('fails on a dataset rejection that is not an Error, as one with no HTTP status', async () => {
      fetchDatasetById.mockRejectedValue('plain failure');

      const message = await failureOf(['exp-a', 'exp-b']);

      expect(message).toContain('dataset ds-1 (no HTTP status: plain failure)');
      expect(stdout).not.toHaveBeenCalled();
    });

    it('still warns and omits expected answers on a client error reading the dataset', async () => {
      fetchDatasetById.mockRejectedValue(
        Object.assign(new Error('Unprocessable Entity'), { response: { status: 422 } })
      );

      await run(['exp-a', 'exp-b']);

      expect(progressLines()).toContain(
        warnLine(
          'Could not read dataset ds-1 (422 Unprocessable Entity); its expected answers are omitted.'
        )
      );
      expect(stdout).toHaveBeenCalledTimes(1);
      // The report says it too: a reader of the file cannot see the terminal, and an expected
      // column that is empty because the read failed must not look like one that was always empty.
      expect(printed()).toContain(
        '> **Warning:** Could not read dataset ds-1 (422 Unprocessable Entity); its expected answers are omitted.'
      );
    });

    it('still warns and omits expected answers when the dataset read is a 404', async () => {
      fetchDatasetById.mockRejectedValue(
        Object.assign(new Error('Not Found'), { response: { status: 404 } })
      );

      await run(['exp-a', 'exp-b']);

      expect(progressLines()).toContain(
        warnLine('Could not read dataset ds-1 (404 Not Found); its expected answers are omitted.')
      );
      expect(stdout).toHaveBeenCalledTimes(1);
    });

    it('classifies the top-level status a KbnClientRequesterError carries as fatal too', async () => {
      // The real client's error has `status` on the error itself, not under `response`.
      const unauthorized = Object.assign(
        new Error('[GET /api/evals/datasets/ds-1] 401 Unauthorized -- {"statusCode":401}'),
        { status: 401 }
      );
      fetchDatasetById.mockRejectedValue(unauthorized);

      const message = await failureOf(['exp-a', 'exp-b']);

      expect(message).toContain('dataset ds-1 (HTTP 401');
      expect(stdout).not.toHaveBeenCalled();
    });

    it('warns when the dataset no longer exists', async () => {
      fetchDatasetById.mockResolvedValue(null);

      await run(['exp-a', 'exp-b']);

      expect(progressLines()).toContain(
        warnLine('Dataset ds-1 was not found; its expected answers are omitted.')
      );
    });
  });

  describe('streams', () => {
    it('keeps stdout to the report alone and sends progress and warnings to stderr', async () => {
      // A dataset that cannot be read makes the command warn while it builds the report.
      fetchDatasetById.mockRejectedValue(
        Object.assign(new Error('boom'), { response: { status: 400 } })
      );

      await run(['exp-a', 'exp-b']);

      // stdout: the report and nothing else, in a single write.
      expect(stdout).toHaveBeenCalledTimes(1);
      const report = printed();
      expect(report).toContain('answer from exp-a');
      expect(report).toContain('answer from exp-b');
      expect(report.startsWith('# ')).toBe(true);
      expect(report).not.toContain('Reading stored output');
      expect(report).not.toContain('Reading 0 trace(s)');
      // The one thing that is both: a warning about the report's own completeness is in the report,
      // so a reader of the file sees why the expected answers are missing, and it is logged too.
      expect(report).toContain(
        '> **Warning:** Could not read dataset ds-1 (400 boom); its expected answers are omitted.'
      );

      // stderr: the progress lines and the warning, each at its own level.
      expect(progressLines()).toEqual([
        infoLine('Reading stored output for 4 example repetition(s)...'),
        infoLine('Reading 0 trace(s)...'),
        warnLine('Could not read dataset ds-1 (400 boom); its expected answers are omitted.'),
      ]);
    });
  });

  it('logs the report warnings, such as a capped score read', async () => {
    getExperimentScoresWithTotal.mockImplementation(async (experimentId: string) => ({
      scores: [score(experimentId, 'ex-1', 1)],
      total: 1,
      capped: experimentId === 'exp-a',
    }));

    await run(['exp-a', 'exp-b']);

    expect(progressLines()).toEqual(
      expect.arrayContaining([expect.stringContaining('Experiment exp-a reached the')])
    );
  });
});
