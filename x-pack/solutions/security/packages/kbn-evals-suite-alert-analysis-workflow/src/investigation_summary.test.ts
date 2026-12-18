/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { findSummaryViolations } from './investigation_summary';

describe('findSummaryViolations', () => {
  const entities = ['web-01', 'jdoe'];

  it('accepts a summary that follows the prompt', () => {
    expect(
      findSummaryViolations('Triage found ransomware on `web-01` run by `jdoe`.', entities)
    ).toEqual([]);
  });

  it('flags an empty summary', () => {
    expect(findSummaryViolations('  ', entities)).toEqual(['summary is empty']);
  });

  it('flags a bare entity name', () => {
    expect(findSummaryViolations('Ransomware ran on web-01.', entities)).toEqual([
      'web-01 is not wrapped in backticks',
    ]);
  });

  it('flags pending language, lists and headings', () => {
    const violations = findSummaryViolations('# Title\n- the proposal is pending', []);
    expect(violations).toEqual([
      'uses a heading, list, table or code fence',
      'says something is pending, awaiting or waiting',
    ]);
  });

  it('flags a summary over 120 words', () => {
    expect(findSummaryViolations(Array(121).fill('word').join(' '), [])).toEqual([
      '121 words, the limit is 120',
    ]);
  });
});
