/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { j2aSeed } from './j2a_seed';

const FORBIDDEN = [
  'false positive',
  'true positive',
  'benign',
  'malicious',
  'test',
  'seeded',
  'scripted',
];

describe('j2aSeed', () => {
  const { hostId, alerts, events } = j2aSeed('2b6f0c1e-9d3a-4e57-8a11-c4f7d20b5e96');

  it('carries no string that gives the model the answer', () => {
    const text = JSON.stringify([alerts, events]).toLowerCase().replace(/[_-]/g, ' ');
    expect(FORBIDDEN.filter((word) => text.includes(word))).toStrictEqual([]);
  });

  it('puts every alert and event on one host, with the events the verdict rests on', () => {
    const documents = [...alerts, ...events.map((event) => event.document)];
    expect(documents.map((document) => document['host.id'])).toStrictEqual(
      documents.map(() => hostId)
    );
    expect(events.map(({ document }) => document['process.parent.name'])).toContain('WINWORD.EXE');
    expect(events.map(({ document }) => document['destination.domain'])).toContain(
      'cdn-micros0ft-update.com'
    );
    // Above 50 hits the analysis reads the event list as truncated.
    expect(events.length).toBeLessThan(50);
    expect(new Set(events.map(({ id }) => id)).size).toBe(events.length);
  });
});
