/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { closeHalfOf, collectVerdicts, confidenceFloorOf, notExercisedMessage } from './close_half';

const FLOOR = 0.85;
const IDS = ['fp-1', 'fp-2', 'tp-1', 'tp-2'];

const verdict = (id: string, classification: string, score: number) => ({
  alert_id: id,
  classification,
  confidence_score: score,
  rationale: `why ${id}`,
});

const analysisRun = (...verdicts: unknown[]) => ({ context: { output: { verdicts } } });

const decide = (verdicts: unknown[], closeHalfCompleted: boolean) =>
  closeHalfOf({
    verdicts: collectVerdicts(IDS, [analysisRun(...verdicts)]),
    confidenceFloor: FLOOR,
    closeHalfCompleted,
    analysisRunUnread: false,
  });

describe('closeHalfOf', () => {
  const candidate = verdict('fp-1', 'false_positive', 0.95);

  it('is exercised when there was a candidate and the close half completed', () => {
    expect(decide([candidate], true)).toBe('exercised');
  });

  it('is broken when there was a candidate and a close-half workflow is missing', () => {
    expect(decide([candidate], false)).toBe('broken');
  });

  it('is not exercised when no alert was a candidate', () => {
    const verdicts = [
      verdict('fp-1', 'inconclusive', 0.99),
      verdict('tp-1', 'true_positive', 0.99),
    ];
    expect(decide(verdicts, false)).toBe('not_exercised');
  });

  it('counts a confidence exactly at the floor, and not one just below it', () => {
    expect(decide([verdict('fp-1', 'false_positive', FLOOR)], false)).toBe('broken');
    expect(decide([verdict('fp-1', 'false_positive', FLOOR - 0.001)], false)).toBe('not_exercised');
  });

  it('does not claim there was nothing to close when an analysis run could not be read', () => {
    const run = {
      verdicts: collectVerdicts(IDS, [analysisRun(verdict('fp-1', 'inconclusive', 0.99))]),
      confidenceFloor: FLOOR,
      analysisRunUnread: true,
    };
    expect(closeHalfOf({ ...run, closeHalfCompleted: false })).toBe('broken');
    expect(closeHalfOf({ ...run, closeHalfCompleted: true })).toBe('exercised');
  });

  it('does not take a missing verdict for a candidate', () => {
    expect(decide([], false)).toBe('not_exercised');
  });

  it('does not claim there was nothing to close without verdicts or a floor', () => {
    const unread = { verdicts: undefined, confidenceFloor: FLOOR, analysisRunUnread: false };
    expect(closeHalfOf({ ...unread, closeHalfCompleted: false })).toBe('broken');
    expect(closeHalfOf({ ...unread, closeHalfCompleted: true })).toBe('exercised');
    const noFloor = {
      verdicts: collectVerdicts(IDS, [analysisRun(candidate)]),
      confidenceFloor: undefined,
      analysisRunUnread: false,
    };
    expect(closeHalfOf({ ...noFloor, closeHalfCompleted: false })).toBe('broken');
  });
});

describe('collectVerdicts', () => {
  it('keeps every seeded alert, with its expected label, and marks the missing ones', () => {
    expect(
      collectVerdicts(IDS, [
        analysisRun(verdict('fp-1', 'inconclusive', 0.4)),
        analysisRun(verdict('fp-1', 'false_positive', 0.9)),
      ])
    ).toStrictEqual([
      {
        alert_id: 'fp-1',
        expected: 'false_positive',
        classification: 'false_positive',
        confidence_score: 0.9,
        rationale: 'why fp-1',
      },
      { alert_id: 'fp-2', expected: 'false_positive', verdict: 'missing' },
      { alert_id: 'tp-1', expected: 'true_positive', verdict: 'missing' },
      { alert_id: 'tp-2', expected: 'true_positive', verdict: 'missing' },
    ]);
  });

  it('is undefined when no run has a readable output', () => {
    expect(collectVerdicts(IDS, [])).toBeUndefined();
    expect(collectVerdicts(IDS, [{}, { context: { output: {} } }])).toBeUndefined();
  });
});

describe('confidenceFloorOf', () => {
  it('reads the floor the batch run was started with', () => {
    expect(confidenceFloorOf([{}, { context: { inputs: { confidence_floor: 0.7 } } }])).toBe(0.7);
    expect(confidenceFloorOf([{ context: { inputs: {} } }])).toBeUndefined();
  });
});

describe('notExercisedMessage', () => {
  it('lists each verdict with its confidence', () => {
    const verdicts = collectVerdicts(IDS, [analysisRun(verdict('fp-1', 'inconclusive', 0.4))]);
    const message = notExercisedMessage(verdicts ?? [], FLOOR);
    expect(message).toContain('close_half: not_exercised');
    expect(message).toContain('fp-1 (expected false_positive): inconclusive at 0.4');
    expect(message).toContain('tp-2 (expected true_positive): no verdict');
  });
});
