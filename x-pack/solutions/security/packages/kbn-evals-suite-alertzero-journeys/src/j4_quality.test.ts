/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  ADD_EXCEPTION_ACTION_ID,
  EDIT_RULE_ACTION_ID,
  J4_TEST_TIMEOUT_MS,
  J4_TIME_BUDGET,
  j4Problems,
  j4Quality,
  type J4Result,
  type RuleState,
} from './j4_quality';
import { FP_COUNT, j4Seed, TP_COUNT } from './j4_seed';

const before: RuleState = {
  id: 'r1',
  rule_id: 'rule',
  name: 'rule',
  description: 'rule',
  revision: 0,
  type: 'query',
  language: 'kuery',
  query: 'process.name:*',
  index: ['logs-x-events'],
  risk_score: 40,
  severity: 'medium',
  interval: '5m',
  from: 'now-6m',
  exceptions_list: [],
};

// As the model proposes it, and as the exception list stores it.
const proposed = [{ field: 'process.name', operator: 'is', value: 'nginx' }];
const entries = [{ field: 'process.name', operator: 'included', type: 'match', value: 'nginx' }];
const narrowed = 'process.name:* and not process.name:nginx';

const resultOf = ({
  changeType = 'query',
  input = { query: narrowed },
  action = EDIT_RULE_ACTION_ID,
  ...overrides
}: Partial<J4Result> & {
  changeType?: string;
  input?: Record<string, unknown>;
  action?: string;
} = {}): J4Result => ({
  diagnosis: { change_type: changeType },
  proposal: {
    id: 'p1',
    decision: 'approved',
    status: 'succeeded',
    actionWorkflowId: action,
    actionInput: input,
    actionExecutionId: 'action-run',
  },
  runs: [{ executionId: 'action-run', workflowId: action }],
  ruleBefore: before,
  ruleAfter: { ...before, revision: 1, query: narrowed },
  exceptionItems: [],
  control: { nginx: FP_COUNT, ncat: TP_COUNT },
  after: { nginx: 0, ncat: TP_COUNT },
  ...overrides,
});

const exceptionResult = (overrides: Partial<J4Result> = {}) =>
  resultOf({
    changeType: 'exception',
    action: ADD_EXCEPTION_ACTION_ID,
    input: { name: 'no nginx', entries: proposed },
    ruleAfter: before,
    exceptionItems: [{ name: 'no nginx', entries }],
    ...overrides,
  });

const riskResult = (overrides: Partial<J4Result> = {}) =>
  resultOf({
    changeType: 'risk_score',
    input: { risk_score: 21, severity: 'low' },
    ruleAfter: { ...before, revision: 1, risk_score: 21, severity: 'low' },
    after: undefined,
    control: undefined,
    ...overrides,
  });

const scheduleResult = (overrides: Partial<J4Result> = {}) =>
  resultOf({
    changeType: 'schedule',
    input: { interval: '10m', from: 'now-11m' },
    ruleAfter: { ...before, revision: 1, interval: '10m', from: 'now-11m' },
    after: undefined,
    ...overrides,
  });

const proposalWith = (patch: Record<string, unknown>): J4Result => {
  const result = resultOf();
  return { ...result, proposal: { id: 'p1', ...result.proposal, ...patch } };
};

describe('j4Problems', () => {
  it.each([
    ['query', resultOf()],
    ['exception', exceptionResult()],
    ['risk_score', riskResult()],
    ['schedule', scheduleResult()],
  ])('passes a good %s change', (_, result) => {
    expect(j4Problems(result)).toStrictEqual([]);
  });

  it('passes a list exception, stored as match_any', () => {
    const result = exceptionResult({
      exceptionItems: [
        {
          name: 'no nginx',
          entries: [
            { field: 'process.name', operator: 'included', type: 'match_any', value: ['nginx'] },
          ],
        },
      ],
    });
    const actionInput = {
      name: 'no nginx',
      entries: [{ field: 'process.name', operator: 'is_one_of', values: ['nginx'] }],
    };
    expect(
      j4Problems({ ...result, proposal: { id: 'p1', ...result.proposal, actionInput } })
    ).toStrictEqual([]);
  });

  it.each([
    ['an unreadable diagnosis', resultOf({ diagnosis: undefined }), 'not exercised'],
    ['an unknown change type', resultOf({ changeType: 'block_list' }), 'block_list'],
    ['a threshold change', resultOf({ changeType: 'threshold' }), 'cannot check: threshold'],
    ['a manual change', resultOf({ changeType: 'manual' }), 'not_exercised'],
    ['no proposal', resultOf({ proposal: undefined }), 'approval was not exercised'],
    ['a dismissed proposal', proposalWith({ decision: 'dismissed' }), 'is not approved'],
    ['a failed action', proposalWith({ status: 'failed' }), 'did not succeed'],
    ['another action', resultOf({ action: ADD_EXCEPTION_ACTION_ID }), 'not the action of a query'],
    ['no action run id', proposalWith({ actionExecutionId: undefined }), 'not in the trace'],
    ['an action run outside the trace', resultOf({ runs: [] }), 'not in the trace'],
    ['an unreadable rule', resultOf({ ruleAfter: undefined }), 'unreadable after the change'],
    ['another query', resultOf({ ruleAfter: { ...before, revision: 1 } }), "the rule's query is"],
    [
      'an unchanged revision',
      resultOf({ ruleAfter: { ...before, query: narrowed } }),
      'was not changed',
    ],
    ['a missing exception item', exceptionResult({ exceptionItems: [] }), 'no exception item'],
    [
      'other exception entries',
      exceptionResult({ exceptionItems: [{ name: 'no nginx', entries: [] }] }),
      'no exception item',
    ],
    [
      'unreadable exception items',
      exceptionResult({ exceptionItems: undefined }),
      'items are unreadable',
    ],
    [
      'another risk score',
      riskResult({ ruleAfter: { ...before, revision: 1, severity: 'low' } }),
      "the rule's risk_score is",
    ],
    [
      'another severity',
      riskResult({ ruleAfter: { ...before, revision: 1, risk_score: 21 } }),
      "the rule's severity is",
    ],
    [
      'another interval',
      scheduleResult({ ruleAfter: { ...before, revision: 1, from: 'now-11m' } }),
      "the rule's interval is",
    ],
    [
      'another from',
      scheduleResult({ ruleAfter: { ...before, revision: 1, interval: '10m' } }),
      "the rule's from is",
    ],
    ['a lost true positive', resultOf({ after: { nginx: 0, ncat: 1 } }), 'keeps 1 of 2'],
    ['a rule that matches nothing', resultOf({ after: { nginx: 0, ncat: 0 } }), 'keeps 0 of 2'],
    ['a kept false positive', resultOf({ after: { nginx: 3, ncat: 2 } }), 'still alerts on 3'],
    [
      'a lost true positive behind an exception',
      exceptionResult({ after: { nginx: 0, ncat: 0 } }),
      'keeps 0 of 2',
    ],
    ['no preview after the change', resultOf({ after: undefined }), 'has no preview'],
    ['a blind control', resultOf({ control: { nginx: 0, ncat: 0 } }), 'was not exercised'],
    ['no control', resultOf({ control: undefined }), 'was not exercised'],
  ])('fails on %s and quotes the model', (_, result, reason) => {
    const problems = j4Problems(result);
    expect(problems).toContainEqual(expect.stringContaining(reason));
    expect(problems.every((problem) => problem.includes('the model answered'))).toBe(true);
  });
});

describe('j4Quality', () => {
  const counts = {
    current_succeeded: true,
    current_alert_count: 12,
    proposed_succeeded: true,
    proposed_alert_count: 2,
  };

  it('records the backtest counts and the processes of a query change', () => {
    expect(j4Quality(resultOf(), counts)).toMatchObject({
      exercised: 'exercised',
      backtest: { currentAlertCount: 12, proposedAlertCount: 2 },
      process_after: { nginx: 0, ncat: 2 },
    });
  });

  it.each(['risk_score', 'schedule'])('records no backtest for a %s change', (changeType) => {
    expect(j4Quality(resultOf({ changeType }), counts)).toMatchObject({
      backtest: 'not_applicable',
      process_after: 'not_applicable',
    });
  });

  it('records a manual change as not exercised', () => {
    expect(j4Quality(resultOf({ changeType: 'manual' }), undefined)).toMatchObject({
      exercised: 'not_exercised',
    });
  });
});

describe('J4_TIME_BUDGET', () => {
  it('waits for a proposal longer than the diagnosis may take', () => {
    expect(J4_TIME_BUDGET.proposalMs).toBeGreaterThan(10 * 60_000);
  });

  it('gives the test longer than all its waits', () => {
    const waits = Object.values(J4_TIME_BUDGET).reduce((sum, ms) => sum + ms, 0);
    expect(J4_TEST_TIMEOUT_MS).toBeGreaterThan(waits);
  });
});

describe('j4Seed', () => {
  it('seeds both processes inside one rule window before the newest false positive', () => {
    const { events, alerts, newestAlertAt } = j4Seed();
    const names = events.map((event) => event['process.name']);
    expect(names.filter((name) => name === 'nginx')).toHaveLength(FP_COUNT);
    expect(names.filter((name) => name === 'ncat')).toHaveLength(TP_COUNT);
    for (const event of events) {
      const age = Date.parse(newestAlertAt) - Date.parse(event['@timestamp']);
      expect(age).toBeGreaterThan(0);
      expect(age).toBeLessThan(5 * 60_000);
    }
    const seeded = alerts({ spaceId: 's', rule: { ...before, ruleId: 'rule' }, tags: ['t'] });
    expect(seeded).toHaveLength(FP_COUNT);
    expect(seeded[0].document['@timestamp']).toBe(newestAlertAt);
  });
});
