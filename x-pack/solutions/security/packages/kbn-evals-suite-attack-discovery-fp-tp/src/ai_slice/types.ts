/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/** The four AI-tooling dataset folders of splunk/attack_data this slice labels. */
export type AiSliceFolder = 'mcp' | 'm365_copilot' | 'aws_bedrock_claude' | 'ollama';

/**
 * `attack` items are the positives and `benign` / `test_harness` items the negatives.
 * `anomaly` (risky but not an attack) and `context` items are reported on their own and kept out of precision and recall.
 */
export type AiSliceLabel = 'attack' | 'benign' | 'test_harness' | 'anomaly' | 'context';

/** MITRE ATLAS technique ids, all present in ATLAS-2026.11. */
export type AtlasTechniqueId =
  | 'AML.T0025'
  | 'AML.T0029'
  | 'AML.T0034'
  | 'AML.T0040'
  | 'AML.T0051.000'
  | 'AML.T0051.001'
  | 'AML.T0053'
  | 'AML.T0054'
  | 'AML.T0055'
  | 'AML.T0069.002'
  | 'AML.T0081'
  | 'AML.T0083'
  | 'AML.T0085'
  | 'AML.T0086'
  | 'AML.T0098'
  | 'AML.T0101';

/** Inbound records whose ISO-8601 UTC timestamp lies in `[from, to]`, both inclusive. */
export interface TimeWindowLocator {
  readonly kind: 'time';
  readonly from: string;
  readonly to: string;
}

/** Zero-based CSV data rows (header excluded) or zero-based NDJSON records, both inclusive. */
export interface IndexRangeLocator {
  readonly kind: 'row' | 'record';
  readonly from: number;
  readonly to: number;
}

/** Zero-based NDJSON records listed one by one. */
export interface IndexListLocator {
  readonly kind: 'records';
  readonly indices: readonly number[];
}

/** One-based log lines, both inclusive. */
export interface LineRangeLocator {
  readonly kind: 'line';
  readonly from: number;
  readonly to: number;
}

export type AiSliceLocator =
  | TimeWindowLocator
  | IndexRangeLocator
  | IndexListLocator
  | LineRangeLocator;

export interface AiSliceItem {
  readonly id: string;
  readonly folder: AiSliceFolder;
  /** Path of the source file relative to the dataset folder root. */
  readonly file: string;
  readonly locator: AiSliceLocator;
  readonly label: AiSliceLabel;
  /** Empty for `benign`, `test_harness` and `context` items. */
  readonly techniques: readonly AtlasTechniqueId[];
  /** Why the item has its label, described without copying the source content. */
  readonly rationale: string;
  /** Splunk security_content detections that cover the same data; an independent reference, not the gold. */
  readonly referenceDetections: readonly string[];
  /** True when the source data was generated for the detection rather than captured. */
  readonly synthetic: boolean;
}

/** A position in a source file that a detector flagged. */
export type AiSliceHit =
  | { readonly file: string; readonly timestamp: string }
  | { readonly file: string; readonly row: number }
  | { readonly file: string; readonly record: number }
  | { readonly file: string; readonly line: number };
