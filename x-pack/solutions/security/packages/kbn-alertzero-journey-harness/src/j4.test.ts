/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { FP_ALERT_COUNT, readBacktestOutcome, ruleTuningHistory, TP_EVENT_COUNT } from './j4';

describe('ruleTuningHistory', () => {
  it('seeds both processes inside one rule window before the newest false positive', () => {
    const { events, alerts, newestAlertAt } = ruleTuningHistory();
    const names = events.map((event) => event['process.name']);
    expect(names.filter((name) => name === 'nginx')).toHaveLength(FP_ALERT_COUNT);
    expect(names.filter((name) => name === 'ncat')).toHaveLength(TP_EVENT_COUNT);
    for (const event of events) {
      const age = Date.parse(newestAlertAt) - Date.parse(event['@timestamp']);
      expect(age).toBeGreaterThan(0);
      expect(age).toBeLessThan(5 * 60_000);
    }
    const rule = { id: 'id', ruleId: 'rule', name: 'name', revision: 0 };
    const seeded = alerts({ spaceId: 's', rule, tags: ['t'] });
    expect(seeded).toHaveLength(FP_ALERT_COUNT);
    expect(seeded[0].document['@timestamp']).toBe(newestAlertAt);
    expect(alerts({ spaceId: 's', rule, count: 3 })).toHaveLength(3);
  });
});

describe('readBacktestOutcome', () => {
  const counts = {
    current_succeeded: true,
    current_alert_count: 12,
    proposed_succeeded: true,
    proposed_alert_count: 2,
  };

  it('reads the counts', () => {
    expect(readBacktestOutcome({ ...counts, other: 1 })).toStrictEqual(counts);
  });

  it('reads nothing from another shape', () => {
    expect(readBacktestOutcome({ ...counts, proposed_alert_count: '2' })).toBeUndefined();
    expect(readBacktestOutcome(undefined)).toBeUndefined();
  });
});
