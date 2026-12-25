/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import type { ChainTrace } from '@kbn/alertzero-journey-harness';
import { recordingFailedRun, type JourneyTrace } from './failed_run_record';

type Status = ChainTrace['nodes'][number]['status'];

const trace: ChainTrace = {
  rootExecutionId: 'root',
  nodes: [
    { executionId: 'root', workflowId: 'worker-space', status: 'completed' as Status },
    {
      executionId: 'child',
      workflowId: 'wf',
      status: 'running' as Status,
      parentExecutionId: 'root',
    },
  ],
};

describe('recordingFailedRun', () => {
  let dir: string;
  const log = { info: jest.fn(), error: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();
    dir = await mkdtemp(path.join(os.tmpdir(), 'failed-run-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const run = (journey: (kept: JourneyTrace) => Promise<void>, recordDir = dir) =>
    recordingFailedRun(
      {
        rootWorkflowId: 'worker',
        log,
        input: () => ({
          dir: recordDir,
          journey: 'j',
          scenarioId: 's',
          incidentId: 'i',
          gitSha: 'sha',
          modelPins: {},
          milestones: {},
        }),
      },
      journey
    );

  const records = async () =>
    Promise.all(
      (await readdir(dir)).map(async (file) =>
        JSON.parse(await readFile(path.join(dir, file), 'utf8'))
      )
    );

  /** As `withWorker`: the teardown runs in `finally`, and its error replaces the run's. */
  const withTeardown = async (callback: (worker: null) => Promise<void>, teardown?: Error) => {
    await callback(null).finally(() => {
      if (teardown) {
        throw teardown;
      }
    });
  };

  it('writes the last readable trace and fails with the error of the follow', async () => {
    const failure = new Error('the follow timed out');
    await expect(
      run(async ({ keep, guard }) => {
        await withTeardown(
          guard(async () => {
            keep(trace);
            throw failure;
          })
        );
      })
    ).rejects.toBe(failure);
    const [record, ...others] = await records();
    expect(others).toEqual([]);
    expect(record.segments.map((segment: { workflow_id: string }) => segment.workflow_id)).toEqual([
      'worker',
      'wf',
    ]);
    expect(record.quality).toEqual({
      run_error: 'Error: the follow timed out',
      trace: 'last_readable',
      verdict: {
        workflows: {},
        problems: ['the run failed: Error: the follow timed out'],
        passed: false,
      },
    });
    expect(record.totals.cost_usd).toBe('unattributed');
  });

  it('keeps the error of the run when the teardown fails too, and records both', async () => {
    const failure = new Error('decide failed');
    await expect(
      run(async ({ guard }) => {
        await withTeardown(
          guard(async () => {
            throw failure;
          }),
          new Error('disable failed')
        );
      })
    ).rejects.toBe(failure);
    const [record] = await records();
    expect(record.quality.teardown_error).toBe('Error: disable failed');
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('disable failed'));
  });

  it('fails a run whose follow passed and whose teardown did not', async () => {
    const failure = new Error('disable failed');
    await expect(
      run(async ({ keep, guard }) => {
        await withTeardown(
          guard(async () => keep(trace)),
          failure
        );
      })
    ).rejects.toBe(failure);
    const [record] = await records();
    expect(record.quality.trace).toBe('last_readable');
    expect(record.quality.verdict.passed).toBe(false);
  });

  it('says so when no trace was ever read', async () => {
    await expect(
      run(async () => {
        throw new Error('no first execution');
      })
    ).rejects.toThrow('no first execution');
    const [record] = await records();
    expect(record.segments).toEqual([]);
    expect(record.quality.trace).toBe('never_read');
    expect(record.quality.verdict.passed).toBe(false);
    expect(record.totals.cost_usd).toBe('unattributed');
  });

  it('writes no second record once the journey wrote its own', async () => {
    await expect(
      run(async ({ recorded }) => {
        recorded();
        throw new Error('assertion');
      })
    ).rejects.toThrow('assertion');
    expect(await records()).toEqual([]);
  });

  it('writes nothing for a run that passes', async () => {
    await run(async ({ keep }) => keep(trace));
    expect(await records()).toEqual([]);
  });

  it('keeps the error of the run when the record cannot be written', async () => {
    const notADirectory = path.join(dir, 'file');
    await writeFile(notADirectory, '');
    await expect(
      run(async () => {
        throw new Error('the run');
      }, notADirectory)
    ).rejects.toThrow('the run');
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('was not written'));
  });
});
