/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { AiSliceItem, AiSliceLocator } from './types';
import { AI_SLICE_ITEMS } from './labels';

const indicesOf = (locator: AiSliceLocator): number[] => {
  switch (locator.kind) {
    case 'records':
      return [...locator.indices];
    case 'row':
    case 'record':
    case 'line':
      return Array.from({ length: locator.to - locator.from + 1 }, (_, i) => locator.from + i);
    case 'time':
      return [];
  }
};

const itemsIn = (file: string): AiSliceItem[] =>
  AI_SLICE_ITEMS.filter((item) => item.file === file);

/** Record counts of the source files whose every row or record is labelled. */
const FULLY_LABELLED: Readonly<Record<string, number>> = {
  'm365_copilot/copilot_prompt_logs.csv': 177,
  'aws_bedrock_claude/aws_bedrock_claude_possible_prompt_injection.ndjson': 15,
  'aws_bedrock_claude/aws_bedrock_claude_hostile_prompt_sentiment.ndjson': 15,
  'aws_bedrock_claude/aws_bedrock_claude_sensitive_data_in_prompts.ndjson': 13,
  'aws_bedrock_claude/aws_bedrock_claude_high_risk_filesystem_and_exec_tool_invocation.ndjson': 19,
  'aws_bedrock_claude/aws_bedrock_claude_cross_region_possible_inference_abuse.ndjson': 2,
  'aws_bedrock_claude/aws_bedrock_claude_excessive_use_of_tokens.ndjson': 40,
  'aws_bedrock_claude/aws_bedrock_claude_unusually_large_prompts.ndjson': 133,
};

describe('AI-tooling slice labels', () => {
  it('gives every item a unique id', () => {
    const ids = AI_SLICE_ITEMS.map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('gives attack items a technique and benign, harness and context items none', () => {
    for (const { id, label, techniques } of AI_SLICE_ITEMS) {
      if (label === 'attack') {
        expect({ id, count: techniques.length > 0 }).toEqual({ id, count: true });
      }
      if (label === 'benign' || label === 'test_harness' || label === 'context') {
        expect({ id, techniques }).toEqual({ id, techniques: [] });
      }
    }
  });

  it('uses ordered, valid locators', () => {
    for (const { id, locator } of AI_SLICE_ITEMS) {
      if (locator.kind === 'time') {
        expect(Number.isNaN(Date.parse(locator.from))).toBe(false);
        expect({ id, ordered: Date.parse(locator.from) <= Date.parse(locator.to) }).toEqual({
          id,
          ordered: true,
        });
      } else if (locator.kind === 'records') {
        expect(locator.indices.length).toBeGreaterThan(0);
      } else {
        expect({ id, ordered: locator.from <= locator.to }).toEqual({ id, ordered: true });
      }
    }
  });

  it('keeps time windows in one file from overlapping', () => {
    const windows = AI_SLICE_ITEMS.flatMap(({ id, file, locator }) =>
      locator.kind === 'time'
        ? [{ id, file, from: Date.parse(locator.from), to: Date.parse(locator.to) }]
        : []
    ).sort((a, b) => a.from - b.from);
    for (let i = 1; i < windows.length; i++) {
      const previous = windows[i - 1];
      const current = windows[i];
      if (previous.file === current.file) {
        expect({ pair: [previous.id, current.id], overlap: current.from <= previous.to }).toEqual({
          pair: [previous.id, current.id],
          overlap: false,
        });
      }
    }
  });

  it('keeps index locators in one file from overlapping', () => {
    const files = new Set(AI_SLICE_ITEMS.map(({ file }) => file));
    for (const file of files) {
      const indices = itemsIn(file).flatMap(({ locator }) => indicesOf(locator));
      expect({ file, duplicates: indices.length - new Set(indices).size }).toEqual({
        file,
        duplicates: 0,
      });
    }
  });

  it.each(Object.entries(FULLY_LABELLED))(
    'labels every entry of %s exactly once',
    (file, count) => {
      const indices = itemsIn(file)
        .flatMap(({ locator }) => indicesOf(locator))
        .sort((a, b) => a - b);
      expect(indices).toEqual(Array.from({ length: count }, (_, i) => i));
    }
  );

  it('marks only the Bedrock items synthetic', () => {
    for (const { id, folder, synthetic } of AI_SLICE_ITEMS) {
      expect({ id, synthetic }).toEqual({ id, synthetic: folder === 'aws_bedrock_claude' });
    }
  });

  it('has positives and negatives in the scored folders', () => {
    for (const folder of ['mcp', 'm365_copilot', 'aws_bedrock_claude'] as const) {
      const labels = new Set(
        AI_SLICE_ITEMS.filter((item) => item.folder === folder).map(({ label }) => label)
      );
      expect({ folder, attack: labels.has('attack') }).toEqual({ folder, attack: true });
      expect({ folder, negative: labels.has('benign') || labels.has('test_harness') }).toEqual({
        folder,
        negative: true,
      });
    }
  });

  it('keeps ollama out of the score', () => {
    const labels = AI_SLICE_ITEMS.filter(({ folder }) => folder === 'ollama').map(
      ({ label }) => label
    );
    expect(labels.every((label) => label === 'anomaly' || label === 'context')).toBe(true);
  });
});
