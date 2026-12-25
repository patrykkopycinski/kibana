/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  ATTACH_WORKFLOW_ID,
  HANDOFF_ACTION_WORKFLOW_ID,
  PROPOSAL_GATE_WORKFLOW_ID,
  REVIEW_WORKFLOW_ID,
  RUNNER_WORKFLOW_ID,
  type ChainNode,
  type ChainTrace,
} from '@kbn/alertzero-journey-harness';
import {
  hasHandoffBehindGate,
  hasSecondReviewFromAttach,
  j2aQuality,
  j2aVerdictFailure,
  MAX_TEXT_LENGTH,
  namingSecondReview,
  SECOND_REVIEW_NOTE,
} from './j2a_quality';

const STARTED_AT = '2026-01-01T00:00:00.000Z';

const node = (
  executionId: string,
  workflowId: string,
  parentExecutionId?: string,
  status: ChainNode['status'] = 'completed' as ChainNode['status']
): ChainNode => ({
  executionId,
  workflowId,
  status,
  parentExecutionId,
  startedAt: STARTED_AT,
});

const chain = (...nodes: ChainNode[]): ChainTrace => ({
  rootExecutionId: 'root',
  nodes: [node('root', 'floor'), node('runner', RUNNER_WORKFLOW_ID, 'root'), ...nodes],
});

const review = (id: string, parent = 'runner') => node(id, REVIEW_WORKFLOW_ID, parent);

const attack = (id: string) => ({
  id,
  title: `title ${id}`,
  status: 'open',
  covered_seeded_alert_ids: ['s1'],
});

const run = (trace: ChainTrace, attackIds: string[] | undefined, verdicts: [string, string][]) =>
  j2aQuality({
    trace,
    attacks: attackIds?.map(attack),
    reviewReads: new Map(
      verdicts.map(([id, verdict]) => [id, { verdict, attack_id: 'a1', summary: 'why' }])
    ),
    proposals: [],
    seededAlerts: [],
  });

describe('j2aQuality', () => {
  it('passes a true positive and records the review', () => {
    const quality = run(chain(review('r1')), ['a1'], [['r1', 'true_positive']]);
    expect(quality).toStrictEqual({
      attack_count: 1,
      attach: 'not_exercised',
      second_review_from_attach: false,
      reviews: [
        {
          execution_id: 'r1',
          parent_workflow_id: RUNNER_WORKFLOW_ID,
          started_at: STARTED_AT,
          verdict: 'true_positive',
          attack_id: 'a1',
          summary: { text: 'why', truncated: false },
          rationale: null,
        },
      ],
      attacks: [attack('a1')],
      proposals: [],
      seeded_alerts: [],
      outcome: 'true_positive',
    });
    expect(j2aVerdictFailure(quality)).toBeUndefined();
  });

  it('fails a false positive quoting the verdict', () => {
    const quality = run(chain(review('r1')), ['a1'], [['r1', 'false_positive']]);
    expect(quality.outcome).toBe('false_positive');
    expect(j2aVerdictFailure(quality)).toContain('r1: "false_positive"');
    expect(j2aVerdictFailure(quality)).toContain('the handoff was not exercised');
  });

  it('shows a failed analysis as failed, not as an inconclusive verdict', () => {
    const quality = run(chain(review('r1')), ['a1'], [['r1', 'failed']]);
    expect(quality.outcome).toBe('failed');
    expect(j2aVerdictFailure(quality)).toMatch(/^The analysis failed/);
  });

  it('caps the model text and says it did', () => {
    const quality = j2aQuality({
      trace: chain(review('r1')),
      attacks: undefined,
      reviewReads: new Map([
        ['r1', { verdict: 'true_positive', rationale: 'x'.repeat(MAX_TEXT_LENGTH + 1) }],
      ]),
      proposals: undefined,
      seededAlerts: undefined,
    });
    expect(quality.reviews[0].rationale).toStrictEqual({
      text: 'x'.repeat(MAX_TEXT_LENGTH),
      truncated: true,
    });
    expect(quality.reviews[0].summary).toBe('unreadable');
    expect([quality.attacks, quality.proposals, quality.seeded_alerts]).toStrictEqual([
      'unreadable',
      'unreadable',
      'unreadable',
    ]);
  });

  it('fails explicitly when no attack was found', () => {
    const quality = run(chain(), [], []);
    expect(quality.outcome).toBe('no_attack');
    expect(quality.attack_count).toBe(0);
    expect(j2aVerdictFailure(quality)).toMatch(/^No attack found/);
  });

  it('counts one attack and does not pass it on an inconclusive verdict', () => {
    const quality = run(chain(review('r1')), ['a1'], [['r1', 'inconclusive']]);
    expect(quality.attack_count).toBe(1);
    expect(quality.outcome).toBe('inconclusive');
    expect(j2aVerdictFailure(quality)).toContain('"inconclusive"');
  });

  it('records both reviews of two attacks', () => {
    const quality = run(
      chain(review('r1'), review('r2')),
      ['a1', 'a2'],
      [
        ['r1', 'true_positive'],
        ['r2', 'inconclusive'],
      ]
    );
    expect(quality.attack_count).toBe(2);
    expect(quality.reviews.map(({ verdict }) => verdict)).toStrictEqual([
      'true_positive',
      'inconclusive',
    ]);
    expect(quality.second_review_from_attach).toBe(false);
    expect(quality.outcome).toBe('true_positive');
  });

  it('records the second review an attach started', () => {
    const quality = run(
      chain(review('r1'), node('attach', ATTACH_WORKFLOW_ID, 'runner'), review('r2', 'attach')),
      ['a1', 'a2'],
      [
        ['r1', 'true_positive'],
        ['r2', 'true_positive'],
      ]
    );
    expect(quality.attach).toBe('exercised');
    expect(quality.second_review_from_attach).toBe(true);
    expect(quality.reviews[1].parent_workflow_id).toBe(ATTACH_WORKFLOW_ID);
  });

  it('reports unreadable output, never as not exercised', () => {
    const trace = chain(review('r1'));
    trace.nodes[1] = node('runner', RUNNER_WORKFLOW_ID, 'root', 'running' as ChainNode['status']);
    const quality = run(trace, undefined, []);
    expect(quality.attack_count).toBe('unreadable');
    expect(quality.attach).toBe('unreadable');
    expect(quality.reviews[0].verdict).toBe('unreadable');
    expect(quality.outcome).toBe('unreadable');
    expect(j2aVerdictFailure(quality)).toContain('could not be read');
  });

  it('does not pass a run with one verdict unreadable beside a true positive', () => {
    const quality = run(chain(review('r1'), review('r2')), ['a1', 'a2'], [['r1', 'true_positive']]);
    expect(quality.outcome).toBe('unreadable');
  });
});

describe('hasHandoffBehindGate', () => {
  const gate = node('gate', PROPOSAL_GATE_WORKFLOW_ID, 'r1');

  it('accepts an action that descends from the gate run', () => {
    const trace = chain(
      gate,
      node('resolve', 'resolve', 'gate'),
      node('action', HANDOFF_ACTION_WORKFLOW_ID, 'resolve')
    );
    expect(hasHandoffBehindGate(trace)).toBe(true);
  });

  it('refuses an action that bypassed the gate', () => {
    const trace = chain(gate, node('action', HANDOFF_ACTION_WORKFLOW_ID, 'r1'));
    expect(hasHandoffBehindGate(trace)).toBe(false);
  });
});

describe('namingSecondReview', () => {
  const failing = () => Promise.reject(new Error('expected a handoff'));

  it('names a second review first in any failure', async () => {
    const trace = chain(node('attach', ATTACH_WORKFLOW_ID, 'runner'), review('r2', 'attach'));
    await expect(
      namingSecondReview(() => hasSecondReviewFromAttach(trace), failing)
    ).rejects.toThrow(/^Attach started a second review[^]*expected a handoff$/);
    expect(SECOND_REVIEW_NOTE).toContain('already closed the Investigation');
  });

  it('leaves the failure alone without one', async () => {
    const trace = chain(review('r1'), node('attach', ATTACH_WORKFLOW_ID, 'runner'));
    await expect(
      namingSecondReview(() => hasSecondReviewFromAttach(trace), failing)
    ).rejects.toThrow(/^expected a handoff$/);
  });
});
