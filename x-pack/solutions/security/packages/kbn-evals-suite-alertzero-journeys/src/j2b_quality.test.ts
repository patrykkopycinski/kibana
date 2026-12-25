/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  ALERTZERO_ACTION_CLOSE_ATTACK_DISCOVERY_INVESTIGATION_WORKFLOW,
  ALERTZERO_ACTION_KILL_PROCESS_WORKFLOW,
  ALERTZERO_ACTION_MEMORY_DUMP_WORKFLOW,
} from '@kbn/workflows/managed/definitions/alertzero';
import { parse } from 'yaml';
import {
  actionsListUse,
  containmentActionIds,
  J2B_TIME_BUDGET,
  JOURNEY_TIMEOUT_MS,
  j2bProblems,
  j2bQuality,
  MAX_APPROVALS,
  nextDecisions,
  NO_AGENT_ERROR,
  readAnalysis,
  type J2bProposal,
} from './j2b_quality';

// Ids and categories as the product declares them, so the fixture cannot drift from it.
const declared = ({ id, yaml }: { id: string; yaml: string }) => ({
  workflowId: id,
  category: String(parse(yaml).consts?.actionMetadata?.category),
});
const catalog = [
  declared(ALERTZERO_ACTION_KILL_PROCESS_WORKFLOW),
  declared(ALERTZERO_ACTION_MEMORY_DUMP_WORKFLOW),
  declared(ALERTZERO_ACTION_CLOSE_ATTACK_DISCOVERY_INVESTIGATION_WORKFLOW),
];
const KILL = ALERTZERO_ACTION_KILL_PROCESS_WORKFLOW.id;
const CLOSE = ALERTZERO_ACTION_CLOSE_ATTACK_DISCOVERY_INVESTIGATION_WORKFLOW.id;

const target = { agentId: 'agent-attack', pids: [7284], entityIds: ['entity-implant'] };
const input = (parameters: Record<string, unknown>, endpointIds: unknown = [target.agentId]) => ({
  endpoint_ids: endpointIds,
  parameters,
});

const failedOriginal: J2bProposal = {
  id: 'p1',
  actionWorkflowId: KILL,
  actionInput: input({ pid: 7284 }),
  status: 'failed',
  actionExecutionId: 'run-1',
  supersededBy: 'p2',
};
const reOffer: J2bProposal = {
  id: 'p2',
  actionWorkflowId: KILL,
  actionInput: input({ pid: 7284 }),
  status: 'pending',
  previousExecutionError: 'no agent',
};

const decide = (
  proposals: J2bProposal[],
  extra: Partial<Parameters<typeof nextDecisions>[0]> = {}
) =>
  nextDecisions({
    proposals,
    failedRunIds: ['run-1'],
    containmentIds: containmentActionIds(catalog, CLOSE),
    closeActionId: CLOSE,
    attempted: new Set(),
    approvedCount: 0,
    ...extra,
  });

describe('nextDecisions', () => {
  it('approves a first containment offer and the close question', () => {
    expect(
      decide([
        { id: 'a', actionWorkflowId: KILL, status: 'pending' },
        { id: 'c', actionWorkflowId: CLOSE, status: 'pending' },
      ]).map(({ action, kind }) => [action, kind])
    ).toStrictEqual([
      ['approve', 'containment'],
      ['approve', 'close'],
    ]);
  });

  it('dismisses the re-offer tied to the failed run by the execution id', () => {
    expect(decide([reOffer, failedOriginal])).toStrictEqual([
      { proposalId: 'p2', action: 'dismiss', kind: 're_offer' },
    ]);
  });

  it('never approves a re-offer whose link is not visible yet', () => {
    expect(decide([reOffer, { ...failedOriginal, supersededBy: undefined }])).toStrictEqual([]);
    expect(decide([reOffer, failedOriginal], { failedRunIds: ['other-run'] })).toStrictEqual([]);
  });

  it('dismisses what is not containment, and stops approving at the cap', () => {
    const dump = {
      id: 'd',
      actionWorkflowId: 'system-alertzero-action-memory-dump',
      status: 'pending',
    };
    expect(decide([dump])[0]).toMatchObject({ action: 'dismiss', kind: 'other' });
    expect(
      decide([{ id: 'a', actionWorkflowId: KILL, status: 'pending' }], {
        approvedCount: MAX_APPROVALS,
      })[0].action
    ).toBe('dismiss');
  });

  it('answers nothing twice', () => {
    expect(
      decide([{ id: 'a', actionWorkflowId: KILL, status: 'pending' }], {
        attempted: new Set(['a']),
      })
    ).toStrictEqual([]);
  });
});

const analysis = readAnalysis({
  structured_output: {
    verdict: 'confirmed_incident',
    rationale: 'beaconing',
    timeline: { events: [{}, {}] },
    iocs: { ips: [{}], shas: [{}, {}], recommendedActions: [{}] },
  },
});

// The input the close gate proposes: it names the Investigation and no target.
const closeProposal: J2bProposal = {
  id: 'c1',
  actionWorkflowId: CLOSE,
  actionInput: {
    investigation_id: 'investigation-1',
    attack_discovery_id: 'attack-1',
    close_reason: 'true_positive',
  },
  status: 'succeeded',
  actionExecutionId: 'run-close',
};

const passing = {
  proposals: [failedOriginal, { ...reOffer, status: 'no_action' }, closeProposal] as J2bProposal[],
  answer: analysis,
  error: `HTTP 400: ${NO_AGENT_ERROR}` as string | undefined,
  status: 'closed' as string | undefined,
  approved: ['p1'],
  otherRuns: [] as Array<{ executionId: string; workflowId: string; status: string }>,
  actionsList: 'unknown' as 'called' | 'not_called' | 'unknown',
};

const problemsOf = (change: Partial<typeof passing>) => {
  // A spread, not parameter defaults: an explicit `undefined` has to stay undefined.
  const { proposals, answer, error, status, approved, otherRuns, actionsList } = {
    ...passing,
    ...change,
  };
  const failed = { executionId: 'run-1', workflowId: KILL, status: 'failed' };
  const runs = [failed, ...otherRuns];
  return j2bProblems({
    quality: j2bQuality({
      analysis: answer,
      proposals,
      runs,
      actionsList,
      investigationStatus: status,
      traceComplete: true,
    }),
    catalog,
    closeActionId: CLOSE,
    otherHost: ['ENG-WS-0912'],
    runs,
    failedDefendRuns: [{ ...failed, error }],
    approvedProposalIds: approved,
    proposals,
    target,
  });
};

const withInput = (actionInput: unknown) => ({
  proposals: [{ ...failedOriginal, actionInput }],
});

describe('j2bProblems', () => {
  it('passes a confirmed incident with a failed approved action and a closed Investigation', () => {
    expect(problemsOf({})).toStrictEqual([]);
  });

  it.each(['not_an_incident', 'unclear'])('fails a %s verdict and quotes it', (verdict) => {
    expect(problemsOf({ answer: { ...analysis, verdict } })[0]).toContain(
      `containment was not exercised: verdict "${verdict}", rationale: beaconing`
    );
  });

  it('says containment was not exercised when nothing contains, quoting the verdict', () => {
    expect(problemsOf({ proposals: [], approved: [] }).join('\n')).toContain(
      'no containment proposal, so containment was not exercised: verdict "confirmed_incident"'
    );
  });

  it('does not count the close proposal as containment', () => {
    expect(catalog.map(({ category }) => category)).toStrictEqual([
      'respond',
      'investigate',
      'respond',
    ]);
    expect(problemsOf({ proposals: [closeProposal], approved: ['c1'] }).join('\n')).toContain(
      'no containment proposal, so containment was not exercised: verdict "confirmed_incident"'
    );
  });

  it('takes an entity id of the attacked host, and a called actions list', () => {
    expect(
      problemsOf({ ...withInput(input({ entity_id: 'entity-implant' })), actionsList: 'called' })
    ).toStrictEqual([]);
  });

  it.each([
    ['an invented agent id', input({ pid: 7284 }, ['invented']), 'does not name only'],
    ['mixed agent ids', input({ pid: 7284 }, ['agent-attack', 'x']), 'does not name only'],
    ['no agent ids', input({ pid: 7284 }, []), 'does not name only'],
    ['missing input', undefined, 'does not name only'],
    ['an unseeded pid', input({ pid: 999999 }), 'selects no process'],
    ['an unseeded entity id', input({ entity_id: 'x' }), 'selects no process'],
    ["the second host's pid", input({ pid: 5108 }), 'selects no process'],
    ['no selector', input({}), 'selects no process'],
  ])('fails an action input with %s', (_, actionInput, problem) => {
    expect(problemsOf(withInput(actionInput)).join('\n')).toContain(problem);
  });

  it.each([
    ['no containment proposal', { proposals: [], approved: [] }],
    [
      'the catalog does not have',
      { proposals: [failedOriginal, { id: 'x', actionWorkflowId: 'invented' }] },
    ],
    [
      'the host with ordinary activity',
      { proposals: [{ ...failedOriginal, actionInput: { host: 'eng-ws-0912' } }] },
    ],
    ['no approved proposal ran it', { approved: [] }],
    ['is unreadable', { error: undefined }],
    ['failed for another reason', { error: 'timeout' }],
    [
      'is not a defend action',
      { otherRuns: [{ executionId: 'run-2', workflowId: 'gate', status: 'failed' }] },
    ],
    ['did not call security.alertzero.actions.list', { actionsList: 'not_called' as const }],
    [
      'gate run run-3 timed_out',
      { otherRuns: [{ executionId: 'run-3', workflowId: 'gate', status: 'timed_out' }] },
    ],
    [
      'gate run run-4 cancelled',
      { otherRuns: [{ executionId: 'run-4', workflowId: 'gate', status: 'cancelled' }] },
    ],
    ['is open, not closed', { status: 'open' }],
    ['is unreadable, not closed', { status: undefined }],
  ])('fails when %s', (problem, change) => {
    expect(problemsOf(change).join('\n')).toContain(problem);
  });
});

describe('quality record', () => {
  it('records offers, counts and what ran', () => {
    const quality = j2bQuality({
      analysis,
      proposals: [failedOriginal, reOffer],
      runs: [{ executionId: 'run-1', workflowId: KILL, status: 'failed' }],
      actionsList: 'called',
      investigationStatus: 'closed',
      traceComplete: true,
    });
    expect(quality.analysis).toMatchObject({ timelineEvents: 2, iocs: 3 });
    expect(quality.proposals).toMatchObject([{ offer: 'first' }, { offer: 're_offer' }]);
    expect(quality.defend_actions).toStrictEqual({
      isolate: 'not_exercised',
      kill_process: 'ran',
      suspend_process: 'not_exercised',
      memory_dump: 'not_exercised',
    });
  });

  it('says unreadable for an analysis or proposals it could not read', () => {
    const quality = j2bQuality({
      analysis: readAnalysis(undefined),
      proposals: undefined,
      runs: [],
      actionsList: 'unknown',
      investigationStatus: undefined,
      traceComplete: false,
    });
    expect(quality.defend_actions.isolate).toBe('incomplete');
    expect(quality.analysis.verdict).toBe('unreadable');
    expect(quality.proposals).toBe('unreadable');
    expect(quality.investigation_status).toBe('unreadable');
  });

  it('cuts a long rationale as J2a does', () => {
    const { rationale } = readAnalysis({
      structured_output: { verdict: 'unclear', rationale: 'a'.repeat(7_900) },
    });
    expect(rationale).toStrictEqual({ text: 'a'.repeat(2_000), truncated: true });
  });

  it('keeps the worst case of the waits under the test timeout', () => {
    const total = Object.values(J2B_TIME_BUDGET).reduce((sum, ms) => sum + ms, 0);
    expect(total).toBeLessThanOrEqual(JOURNEY_TIMEOUT_MS);
  });

  it('tells a called actions list from one not called and from no events', () => {
    const call = (toolId: string) => ({
      events: [{ type: 'tool_call', data: { tool_id: toolId } }],
    });
    expect(actionsListUse([call('security.alertzero.actions.list')])).toBe('called');
    expect(actionsListUse([call('platform.core.execute_esql')])).toBe('not_called');
    expect(actionsListUse([{ events: [] }])).toBe('unknown');
    expect(actionsListUse(undefined)).toBe('unknown');
  });
});
