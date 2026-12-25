/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { EsClient } from '@kbn/scout';
import type { SpaceArgs } from '@kbn/alertzero-journey-harness';
import { readAttacks, readBatchCount, readSeededAlerts } from './j2a_reads';

const answering = (hits: unknown[]) =>
  ({ search: async () => ({ hits: { hits } }) }) as unknown as EsClient;

const failing = {
  search: async () => {
    throw new Error('shard failure');
  },
} as unknown as EsClient;

const attackHit = (id: string, alertIds: string[]) => ({
  _id: id,
  _source: {
    'kibana.alert.attack_discovery.title': `title ${id}`,
    'kibana.alert.workflow_status': 'open',
    'kibana.alert.attack_discovery.alert_ids': alertIds,
  },
});

describe('readBatchCount', () => {
  const spaceWith = (stepExecutions: unknown[]) =>
    ({
      apiClient: { get: async () => ({ statusCode: 200, body: { stepExecutions } }) },
      headers: {},
      spaceId: 'space',
    }) as unknown as SpaceArgs;

  it('reads the total of the batch fan-out', async () => {
    const space = spaceWith([{ stepId: 'generate_batches', output: { total: 3 } }]);
    expect(await readBatchCount(space, 'gen')).toBe(3);
  });

  it('throws when the run has no batch total', async () => {
    await expect(readBatchCount(spaceWith([]), 'gen')).rejects.toThrow('no batch count');
  });
});

describe('readAttacks', () => {
  it('reads one attack and the seeded alerts it covers', async () => {
    const errors: string[] = [];
    const esClient = answering([attackHit('a1', ['s2', 'other'])]);
    expect(await readAttacks(esClient, 'space', ['s1', 's2'], errors)).toStrictEqual([
      { id: 'a1', title: 'title a1', status: 'open', covered_seeded_alert_ids: ['s2'] },
    ]);
    expect(errors).toStrictEqual([]);
  });

  it('keeps two attacks apart', async () => {
    const esClient = answering([attackHit('a1', ['s1']), attackHit('a2', ['s2'])]);
    const attacks = await readAttacks(esClient, 'space', ['s1', 's2'], []);
    expect(attacks?.map((attack) => attack.covered_seeded_alert_ids)).toStrictEqual([
      ['s1'],
      ['s2'],
    ]);
  });

  it('marks an attack without its fields unreadable', async () => {
    const errors: string[] = [];
    const esClient = answering([{ _id: 'a1', _source: {} }]);
    expect(await readAttacks(esClient, 'space', ['s1'], errors)).toStrictEqual([
      {
        id: 'a1',
        title: 'unreadable',
        status: 'unreadable',
        covered_seeded_alert_ids: 'unreadable',
      },
    ]);
    expect(errors).toHaveLength(1);
  });

  it('records a failed read instead of throwing', async () => {
    const errors: string[] = [];
    expect(await readAttacks(failing, 'space', ['s1'], errors)).toBeUndefined();
    expect(errors).toStrictEqual(['attacks: Error: shard failure']);
  });
});

describe('readSeededAlerts', () => {
  it('reads each status, and marks a missing alert unreadable', async () => {
    const errors: string[] = [];
    const esClient = answering([
      { _id: 's1', _source: { 'kibana.alert.workflow_status': 'acknowledged' } },
    ]);
    expect(await readSeededAlerts(esClient, 'space', ['s1', 's2'], errors)).toStrictEqual([
      { id: 's1', workflow_status: 'acknowledged' },
      { id: 's2', workflow_status: 'unreadable' },
    ]);
    expect(errors).toStrictEqual(['alert s2: no workflow status']);
  });

  it('records a failed read instead of throwing', async () => {
    const errors: string[] = [];
    expect(await readSeededAlerts(failing, 'space', ['s1'], errors)).toBeUndefined();
    expect(errors).toHaveLength(1);
  });
});
