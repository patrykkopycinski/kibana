/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { AiSliceItem } from './types';
import { formatAiSliceReport, scoreAiSlice } from './score';

const base = {
  rationale: 'test',
  referenceDetections: [],
  synthetic: false,
} as const;

const ITEMS: readonly AiSliceItem[] = [
  {
    ...base,
    id: 'window-attack',
    folder: 'mcp',
    file: 'mcp/a.log',
    locator: { kind: 'time', from: '2026-01-01T00:00:10.000Z', to: '2026-01-01T00:00:20.000Z' },
    label: 'attack',
    techniques: ['AML.T0053'],
  },
  {
    ...base,
    id: 'window-harness',
    folder: 'mcp',
    file: 'mcp/a.log',
    locator: { kind: 'time', from: '2026-01-01T00:00:00.000Z', to: '2026-01-01T00:00:05.000Z' },
    label: 'test_harness',
    techniques: [],
  },
  {
    ...base,
    id: 'row-attack',
    folder: 'm365_copilot',
    file: 'm/p.csv',
    locator: { kind: 'row', from: 3, to: 3 },
    label: 'attack',
    techniques: ['AML.T0054'],
  },
  {
    ...base,
    id: 'row-benign',
    folder: 'm365_copilot',
    file: 'm/p.csv',
    locator: { kind: 'row', from: 0, to: 2 },
    label: 'benign',
    techniques: [],
  },
  {
    ...base,
    id: 'records-anomaly',
    folder: 'm365_copilot',
    file: 'm/a.log',
    locator: { kind: 'records', indices: [4, 9] },
    label: 'anomaly',
    techniques: [],
  },
  {
    ...base,
    id: 'line-context',
    folder: 'ollama',
    file: 'o/s.log',
    locator: { kind: 'line', from: 10, to: 20 },
    label: 'context',
    techniques: [],
  },
];

describe('scoreAiSlice', () => {
  it('scores a perfect detector', () => {
    const report = scoreAiSlice(ITEMS, [
      { file: 'mcp/a.log', timestamp: '2026-01-01T00:00:10.000Z' },
      { file: 'mcp/a.log', timestamp: '2026-01-01T00:00:20.000Z' },
      { file: 'm/p.csv', row: 3 },
    ]);
    expect(report.overall).toEqual({
      attacks: 2,
      attacksDetected: 2,
      negatives: 2,
      negativesFlagged: 0,
      precision: 1,
      recall: 1,
    });
    expect(report.items.find(({ id }) => id === 'window-attack')?.hits).toBe(2);
  });

  it('counts misses, false alarms, unscored flags and unmatched hits', () => {
    const report = scoreAiSlice(ITEMS, [
      { file: 'mcp/a.log', timestamp: '2026-01-01T00:00:05.000Z' },
      { file: 'mcp/a.log', timestamp: '2026-01-01T00:00:07.000Z' },
      { file: 'm/p.csv', row: 3 },
      { file: 'm/p.csv', row: 1 },
      { file: 'm/a.log', record: 9 },
      { file: 'm/a.log', record: 5 },
      { file: 'o/s.log', line: 15 },
      { file: 'other.log', line: 15 },
    ]);
    expect(report.overall).toEqual({
      attacks: 2,
      attacksDetected: 1,
      negatives: 2,
      negativesFlagged: 2,
      precision: 1 / 3,
      recall: 0.5,
    });
    expect(report.byFolder.mcp).toMatchObject({ attacksDetected: 0, negativesFlagged: 1 });
    expect(report.byFolder.ollama).toMatchObject({ attacks: 0, precision: null, recall: null });
    expect(report.flaggedOutsideScore).toEqual(['records-anomaly', 'line-context']);
    expect(report.unmatchedHits).toHaveLength(3);
  });

  it('does not match a hit to an item in another file or of another kind', () => {
    const report = scoreAiSlice(ITEMS, [
      { file: 'm/p.csv', record: 3 },
      { file: 'mcp/b.log', timestamp: '2026-01-01T00:00:15.000Z' },
    ]);
    expect(report.overall.attacksDetected).toBe(0);
    expect(report.unmatchedHits).toHaveLength(2);
  });

  it('reports no precision when nothing is flagged', () => {
    const { overall } = scoreAiSlice(ITEMS, []);
    expect(overall.precision).toBeNull();
    expect(overall.recall).toBe(0);
  });

  it('rejects an invalid hit timestamp', () => {
    expect(() => scoreAiSlice(ITEMS, [{ file: 'mcp/a.log', timestamp: 'yesterday' }])).toThrow(
      'Invalid timestamp'
    );
  });

  it('formats a report', () => {
    const text = formatAiSliceReport(scoreAiSlice(ITEMS, [{ file: 'm/p.csv', row: 1 }]));
    expect(text).toContain('| all | 0/2 | 1/2 | 0.000 | 0.000 |');
    expect(text).toContain('Missed attacks: window-attack, row-attack');
    expect(text).toContain('Flagged negatives: row-benign');
  });
});
