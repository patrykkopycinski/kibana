/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { AiSliceFolder, AiSliceHit, AiSliceItem, AiSliceLabel } from './types';

const POSITIVE: ReadonlySet<AiSliceLabel> = new Set(['attack']);
const NEGATIVE: ReadonlySet<AiSliceLabel> = new Set(['benign', 'test_harness']);

export interface AiSliceCounts {
  readonly attacks: number;
  readonly attacksDetected: number;
  readonly negatives: number;
  readonly negativesFlagged: number;
  /** `null` when nothing positive or negative was flagged. */
  readonly precision: number | null;
  /** `null` when there are no attack items. */
  readonly recall: number | null;
}

export interface AiSliceItemResult {
  readonly id: string;
  readonly folder: AiSliceFolder;
  readonly label: AiSliceLabel;
  readonly flagged: boolean;
  readonly hits: number;
}

export interface AiSliceReport {
  readonly overall: AiSliceCounts;
  readonly byFolder: Readonly<Partial<Record<AiSliceFolder, AiSliceCounts>>>;
  readonly items: readonly AiSliceItemResult[];
  /** Flagged `anomaly` and `context` items, which count toward neither precision nor recall. */
  readonly flaggedOutsideScore: readonly string[];
  /** Hits that fall in no labelled item. */
  readonly unmatchedHits: readonly AiSliceHit[];
}

const toMillis = (iso: string): number => {
  const millis = Date.parse(iso);
  if (Number.isNaN(millis)) {
    throw new Error(`Invalid timestamp: ${iso}`);
  }
  return millis;
};

const covers = (item: AiSliceItem, hit: AiSliceHit): boolean => {
  if (item.file !== hit.file) {
    return false;
  }
  const { locator } = item;
  switch (locator.kind) {
    case 'time':
      return (
        'timestamp' in hit &&
        toMillis(hit.timestamp) >= toMillis(locator.from) &&
        toMillis(hit.timestamp) <= toMillis(locator.to)
      );
    case 'row':
      return 'row' in hit && hit.row >= locator.from && hit.row <= locator.to;
    case 'record':
      return 'record' in hit && hit.record >= locator.from && hit.record <= locator.to;
    case 'records':
      return 'record' in hit && locator.indices.includes(hit.record);
    case 'line':
      return 'line' in hit && hit.line >= locator.from && hit.line <= locator.to;
  }
};

const ratio = (numerator: number, denominator: number): number | null =>
  denominator === 0 ? null : numerator / denominator;

const countResults = (results: readonly AiSliceItemResult[]): AiSliceCounts => {
  const positives = results.filter(({ label }) => POSITIVE.has(label));
  const negatives = results.filter(({ label }) => NEGATIVE.has(label));
  const attacksDetected = positives.filter(({ flagged }) => flagged).length;
  const negativesFlagged = negatives.filter(({ flagged }) => flagged).length;
  return {
    attacks: positives.length,
    attacksDetected,
    negatives: negatives.length,
    negativesFlagged,
    precision: ratio(attacksDetected, attacksDetected + negativesFlagged),
    recall: ratio(attacksDetected, positives.length),
  };
};

/**
 * Scores a detector's hits against the labelled items: an item is flagged when at least one hit falls inside it.
 */
export const scoreAiSlice = (
  items: readonly AiSliceItem[],
  hits: readonly AiSliceHit[]
): AiSliceReport => {
  const hitCounts = new Map<string, number>();
  const unmatchedHits: AiSliceHit[] = [];

  for (const hit of hits) {
    const matched = items.filter((item) => covers(item, hit));
    if (matched.length === 0) {
      unmatchedHits.push(hit);
    }
    for (const { id } of matched) {
      hitCounts.set(id, (hitCounts.get(id) ?? 0) + 1);
    }
  }

  const results: AiSliceItemResult[] = items.map(({ id, folder, label }) => {
    const count = hitCounts.get(id) ?? 0;
    return { id, folder, label, flagged: count > 0, hits: count };
  });

  const folders = [...new Set(items.map(({ folder }) => folder))];
  const byFolder = Object.fromEntries(
    folders.map((folder) => [
      folder,
      countResults(results.filter((result) => result.folder === folder)),
    ])
  );

  return {
    overall: countResults(results),
    byFolder,
    items: results,
    flaggedOutsideScore: results
      .filter(({ label, flagged }) => flagged && !POSITIVE.has(label) && !NEGATIVE.has(label))
      .map(({ id }) => id),
    unmatchedHits,
  };
};

const formatRatio = (value: number | null): string => (value === null ? 'n/a' : value.toFixed(3));

const formatRow = (name: string, counts: AiSliceCounts): string =>
  `| ${name} | ${counts.attacksDetected}/${counts.attacks} | ${counts.negativesFlagged}/${
    counts.negatives
  } | ${formatRatio(counts.precision)} | ${formatRatio(counts.recall)} |`;

/** Renders a report as a Markdown table plus the lists that fall outside the score. */
export const formatAiSliceReport = (report: AiSliceReport): string => {
  const folderRows = Object.entries(report.byFolder).map(([folder, counts]) =>
    formatRow(folder, counts as AiSliceCounts)
  );
  const missed = report.items
    .filter(({ label, flagged }) => POSITIVE.has(label) && !flagged)
    .map(({ id }) => id);
  const falseAlarms = report.items
    .filter(({ label, flagged }) => NEGATIVE.has(label) && flagged)
    .map(({ id }) => id);

  return [
    '| Folder | Attacks detected | Negatives flagged | Precision | Recall |',
    '| --- | --- | --- | --- | --- |',
    ...folderRows,
    formatRow('all', report.overall),
    '',
    `Missed attacks: ${missed.join(', ') || 'none'}`,
    `Flagged negatives: ${falseAlarms.join(', ') || 'none'}`,
    `Flagged anomaly or context items (not scored): ${
      report.flaggedOutsideScore.join(', ') || 'none'
    }`,
    `Hits outside every item: ${report.unmatchedHits.length}`,
  ].join('\n');
};
