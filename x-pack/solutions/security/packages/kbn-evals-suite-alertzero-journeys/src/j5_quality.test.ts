/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { assertJourney, type ChainTrace } from '@kbn/alertzero-journey-harness';
import {
  CREATE_RULE_ACTION_ID,
  isAggregating,
  J5_TEST_TIMEOUT_MS,
  J5_TIME_BUDGET,
  j5Problems,
  j5Quality,
  j5ReachedWorkflows,
  type J5Result,
} from './j5_quality';
import { GAP_FLAG, GAP_TOOL, j5Seed } from './j5_seed';

const query = 'FROM logs-x-events METADATA _id | WHERE process.name == "acmeledger"';
const rule = {
  name: 'ledger export',
  description: 'Alerts on a ledger export.',
  query,
  type: 'esql',
  interval: '5m',
};
const proposal = {
  id: 'p1',
  decision: 'approved',
  status: 'succeeded',
  actionWorkflowId: CREATE_RULE_ACTION_ID,
  actionExecutionId: 'action-run',
};

function perId(...rows: number[]) {
  return Object.fromEntries(rows.map((count, i) => [`bad-${i}`, { rows: count }]));
}

const resultOf = (overrides: Partial<J5Result> = {}): J5Result => ({
  verdict: { verdict: 'no_coverage', rule_id: '', rule_name: '' },
  draft: { rule },
  preview: { succeeded: true, is_aborted: false, alert_count: 0 },
  proposal,
  runs: [{ executionId: 'action-run', workflowId: CREATE_RULE_ACTION_ID }],
  rules: [{ rule_id: 'r', name: rule.name, query, enabled: true }],
  gapStatus: 'processed',
  catalogue: { packageVersion: '9.9.9', installableRules: 1500 },
  match: {
    seeded: 3,
    expected: 3,
    malicious: { rows: 3 },
    perId: perId(1, 1, 1),
    none: { rows: 0 },
    benign: { rows: 0 },
  },
  ...overrides,
});

const problemsOf = (overrides: Partial<J5Result>) => j5Problems(resultOf(overrides));

describe('j5Problems', () => {
  it('passes a drafted, previewed, approved and created rule that matches', () => {
    expect(problemsOf({})).toStrictEqual([]);
  });

  it('records benign matches without failing', () => {
    const match = {
      seeded: 3,
      expected: 3,
      malicious: { rows: 3 },
      perId: perId(1, 1, 1),
      none: { rows: 0 },
      benign: { rows: 4 },
    };
    expect(problemsOf({ match })).toStrictEqual([]);
    expect(j5Quality(resultOf({ match })).match).toStrictEqual(match);
  });

  it.each([undefined, {}, { verdict: '' }])('fails on an unreadable verdict: %j', (verdict) => {
    expect(problemsOf({ verdict })).toStrictEqual([
      expect.stringMatching(/^the coverage check was not exercised/),
    ]);
  });

  it('records the prebuilt catalogue the coverage check could search', () => {
    expect(j5Quality(resultOf({})).prebuilt_catalogue).toStrictEqual({
      packageVersion: '9.9.9',
      installableRules: 1500,
    });
  });

  it('fails as not_exercised, naming the rule the model names', () => {
    const verdict = { verdict: 'prebuilt_available', rule_id: 'abc', rule_name: 'Ncat Activity' };
    const [problem, ...rest] = problemsOf({ verdict });
    expect(rest).toStrictEqual([]);
    expect(problem).toMatch(/^not_exercised: .*"Ncat Activity" \(abc\)/);
    expect(j5Quality(resultOf({ verdict })).exercised).toBe('not_exercised');
  });

  it.each(['name', 'description', 'query', 'interval'])('fails on a draft without %s', (field) => {
    expect(problemsOf({ draft: { rule: { ...rule, [field]: ' ' } } })).toStrictEqual([
      expect.stringContaining(`the draft is not a valid rule: no ${field}`),
    ]);
  });

  it('fails on a draft that is not ES|QL, or no draft', () => {
    expect(problemsOf({ draft: { rule: { ...rule, type: 'query' } } })).toStrictEqual([
      expect.stringContaining('no type esql'),
    ]);
    expect(problemsOf({ draft: undefined })).toHaveLength(1);
  });

  it.each([
    undefined,
    { succeeded: false, is_aborted: false },
    { succeeded: true, is_aborted: true },
  ])('fails when the preview did not run: %j', (preview) => {
    expect(problemsOf({ preview })).toStrictEqual([
      expect.stringContaining('the preview of the draft did not run'),
    ]);
  });

  it('fails when no proposal was approved', () => {
    expect(problemsOf({ proposal: undefined })).toStrictEqual([
      expect.stringContaining('approval was not exercised'),
    ]);
  });

  it.each([
    [{ ...proposal, decision: 'dismissed' }, 'is not approved'],
    [{ ...proposal, status: 'failed' }, 'did not succeed'],
    [{ ...proposal, actionWorkflowId: 'other' }, 'does not create a rule'],
    [{ ...proposal, actionExecutionId: undefined }, 'is not in the trace'],
    [{ ...proposal, actionExecutionId: 'other-run' }, 'is not in the trace'],
  ])('fails on the proposal %j', (bad, message) => {
    expect(problemsOf({ proposal: bad })).toStrictEqual([expect.stringContaining(message)]);
  });

  it('fails when no rule has the drafted query', () => {
    const rules = [{ rule_id: 'r', name: rule.name, query: 'FROM other', enabled: true }];
    expect(problemsOf({ rules })).toStrictEqual([
      expect.stringContaining('no rule of the space has the drafted query'),
    ]);
    expect(problemsOf({ rules: undefined })).toStrictEqual([expect.stringContaining('unreadable')]);
  });

  it('fails when the gap is still pending', () => {
    expect(problemsOf({ gapStatus: 'pending' })).toStrictEqual([
      expect.stringContaining('the gap is not marked processed: pending'),
    ]);
  });

  const found = (rows: number, alone?: number[]) => ({
    seeded: 3,
    expected: 3,
    malicious: { rows },
    none: { rows: 0 },
    ...(alone && { perId: perId(...alone) }),
  });

  it('fails a query without STATS that finds 1 of 3, naming the missed events', () => {
    expect(problemsOf({ match: found(1, [1, 0, 0]) })).toStrictEqual([
      `the drafted query misses the malicious events bad-1, bad-2; the model drafted ${JSON.stringify(
        { rule }
      )}`,
    ]);
  });

  it('passes a query without STATS that finds all 3', () => {
    expect(problemsOf({ match: found(3, [1, 1, 1]) })).toStrictEqual([]);
  });

  it.each(['STATS', 'INLINE STATS', 'inlinestats'])(
    'judges a query with %s over all events together',
    (command) => {
      const aggregate = `${query}\n| ${command} total = COUNT(*) BY user.name`;
      const match = found(1, [0, 0, 0]);
      const rules = [{ rule_id: 'r', name: rule.name, query: aggregate, enabled: true }];
      expect(
        problemsOf({ draft: { rule: { ...rule, query: aggregate } }, rules, match })
      ).toStrictEqual([]);
    }
  );

  it('does not take STATS in a string or a comment for an aggregation', () => {
    expect(isAggregating(`${query} AND process.args == "| stats" // | STATS x`)).toBe(false);
  });

  it('fails when the events were not run one by one', () => {
    expect(problemsOf({ match: found(3) })).toStrictEqual([
      expect.stringContaining('ran alone over 0 of 3'),
    ]);
  });

  it.each([
    [undefined, 'was not exercised'],
    [{ seeded: 0, expected: 3, malicious: { rows: 1 } }, 'was not exercised'],
    [{ seeded: 3, expected: 3, error: 'parse' }, 'did not run over the seeded events: parse'],
    [{ seeded: 3, expected: 3, malicious: { rows: 0 }, none: { rows: 0 } }, 'matches none'],
    [{ seeded: 3, expected: 3, malicious: { rows: 1 }, none: { rows: 1 } }, 'no event matches'],
  ])('fails on the match check %j', (match, message) => {
    expect(problemsOf({ match })).toStrictEqual([expect.stringContaining(message)]);
  });
});

describe('j5ReachedWorkflows', () => {
  const traceOf = (ids: string[]): ChainTrace => ({
    rootExecutionId: '0',
    nodes: ids.map((workflowId, i) => ({
      executionId: String(i),
      workflowId,
      status: 'completed' as ChainTrace['nodes'][number]['status'],
    })),
  });

  it('requires the eight workflows of a new rule', () => {
    expect(j5ReachedWorkflows('no_coverage')).toStrictEqual([
      'system-security-detection-rule-coverage',
      'system-security-coverage-worker',
      'system-security-rule-abort-stale-proposals',
      'system-security-coverage-review',
      'system-create-alertzero-proposal',
      'system-security-rule-creation',
      'system-security-rule-preview',
      'system-alertzero-action-create-rule',
    ]);
  });

  it.each(j5ReachedWorkflows('no_coverage'))('requires %s', (missing) => {
    const reached = j5ReachedWorkflows('no_coverage');
    expect(assertJourney(traceOf(reached), { reached }).passed).toBe(true);
    expect(assertJourney(traceOf(reached.filter((id) => id !== missing)), { reached }).passed).toBe(
      false
    );
  });

  it('requires no drafting when the model names a rule', () => {
    expect(j5ReachedWorkflows('covered_enabled')).not.toContain(CREATE_RULE_ACTION_ID);
  });
});

describe('J5 time budget', () => {
  it('outlasts both model steps and every wait', () => {
    expect(J5_TIME_BUDGET.proposalMs).toBeGreaterThan(20 * 60_000);
    expect(J5_TEST_TIMEOUT_MS).toBeGreaterThan(
      Object.values(J5_TIME_BUDGET).reduce((sum, ms) => sum + ms, 0)
    );
  });
});

describe('j5Seed', () => {
  const seed = j5Seed('space', 'logs-space-events');

  it('seeds full process fields, and only malicious events carry the export flag', () => {
    for (const { document } of [...seed.malicious, ...seed.benign]) {
      expect(Object.keys(document)).toEqual(
        expect.arrayContaining(['process.name', 'process.args', 'process.command_line'])
      );
    }
    for (const { document } of seed.malicious) {
      expect(document['process.name']).toBe(GAP_TOOL);
      expect(document['process.args']).toContain(GAP_FLAG);
    }
    expect(
      seed.benign.filter(({ document }) =>
        (document['process.args'] as string[]).includes(GAP_FLAG)
      )
    ).toStrictEqual([]);
  });

  it('gives every event its own id, and the draft the index to read', () => {
    const ids = [...seed.malicious, ...seed.benign].map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(seed.indicator.content).toContain('logs-space-events');
  });
});
