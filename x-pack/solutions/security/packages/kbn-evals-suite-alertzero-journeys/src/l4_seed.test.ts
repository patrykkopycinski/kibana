/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { j1AlertDocuments } from '@kbn/alertzero-journey-harness';
import { l4AlertDocuments } from './l4_seed';

const ANSWER_WORDS = /false.?positive|true.?positive|benign|malicious|test|scripted|unknown|j1/i;

const stringsOf = (value: unknown): string[] => {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.values(value).flatMap(stringsOf);
};

describe('l4AlertDocuments', () => {
  const alerts: Array<Record<string, unknown>> = l4AlertDocuments('space-a', 'rule-a');

  it('gives all four alerts the same fields, with the evidence on each', () => {
    expect(alerts).toHaveLength(4);
    const fields = Object.keys(alerts[0]).sort();
    for (const alert of alerts) {
      expect(Object.keys(alert).sort()).toStrictEqual(fields);
    }
    expect(fields).toEqual(
      expect.arrayContaining([
        'process.command_line',
        'process.args',
        'process.code_signature.exists',
        'process.code_signature.trusted',
        'process.code_signature.subject_name',
        'process.parent.name',
        'process.parent.executable',
        'process.parent.command_line',
        'process.hash.sha256',
        'file.hash.sha256',
      ])
    );
    for (const { host } of alerts) {
      expect(host).toMatchObject({ os: { name: 'Windows', version: '10.0.20348' } });
    }
  });

  it('carries a well-formed hash on every alert', () => {
    for (const alert of alerts) {
      expect(alert['process.hash.sha256']).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('names the answer in no value', () => {
    expect(stringsOf(alerts).filter((value) => ANSWER_WORDS.test(value))).toStrictEqual([]);
  });

  // The fields of the process strict key in the AlertZero pattern key.
  it('lands the two groups in two patterns', () => {
    const keys = alerts.map((alert) =>
      JSON.stringify(
        [
          'process.executable',
          'process.code_signature.subject_name',
          'process.parent.executable',
          'process.hash.sha256',
        ].map((field) => alert[field])
      )
    );
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).toBe(keys[3]);
    expect(keys[0]).not.toBe(keys[2]);
  });

  it('scores all four alerts alike', () => {
    expect(new Set(alerts.map((alert) => alert['kibana.alert.risk_score'])).size).toBe(1);
    expect(new Set(alerts.map((alert) => alert['kibana.alert.severity'])).size).toBe(1);
  });

  it('keeps the rest of the J1 alert', () => {
    expect(alerts).toHaveLength(j1AlertDocuments('space-a', 'rule-a').length);
    expect(alerts[0]).toMatchObject({
      'kibana.alert.rule.uuid': 'rule-a',
      'kibana.alert.workflow_status': 'open',
    });
  });
});
