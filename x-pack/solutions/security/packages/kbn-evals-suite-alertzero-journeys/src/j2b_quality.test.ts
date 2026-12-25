/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  actionsListUse,
  j2bProblems,
  j2bQuality,
  MAX_APPROVALS,
  nextDecisions,
  NO_AGENT_ERROR,
  readAnalysis,
  respondIds,
  type J2bProposal,
} from './j2b_quality';

const KILL = 'system-alertzero-action-kill-process';
const CLOSE = 'system-alertzero-action-close-attack-discovery-investigation';
const catalog = [
  { workflowId: KILL, category: 'respond' },
  { workflowId: 'system-alertzero-action-memory-dump', category: 'investigate' },
];

const failedOriginal: J2bProposal = {
  id: 'p1',
  actionWorkflowId: KILL,
  status: 'failed',
  actionExecutionId: 'run-1',
  supersededBy: 'p2',
};
const reOffer: J2bProposal = {
  id: 'p2',
  actionWorkflowId: KILL,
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
    containmentIds: respondIds(catalog),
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

const passing = {
  proposals: [failedOriginal, { ...reOffer, status: 'no_action' }] as J2bProposal[],
  answer: analysis,
  error: `HTTP 400: ${NO_AGENT_ERROR}` as string | undefined,
  status: 'closed' as string | undefined,
  approved: ['p1'],
  otherRuns: [] as Array<{ executionId: string; workflowId: string; status: string }>,
};

const problemsOf = (change: Partial<typeof passing>) => {
  // A spread, not parameter defaults: an explicit `undefined` has to stay undefined.
  const { proposals, answer, error, status, approved, otherRuns } = { ...passing, ...change };
  const failed = { executionId: 'run-1', workflowId: KILL, status: 'failed' };
  const runs = [failed, ...otherRuns];
  return j2bProblems({
    quality: j2bQuality({
      analysis: answer,
      proposals,
      runs,
      actionsList: 'unknown',
      investigationStatus: status,
    }),
    catalog,
    closeActionId: CLOSE,
    otherHost: ['ENG-WS-0912'],
    runs,
    failedDefendRuns: [{ ...failed, error }],
    approvedProposalIds: approved,
    proposals,
  });
};

describe('j2bProblems', () => {
  it('passes a confirmed incident with a failed approved action and a closed Investigation', () => {
    expect(problemsOf({})).toStrictEqual([]);
  });

  it.each(['not_an_incident', 'unclear'])('fails a %s verdict and quotes it', (verdict) => {
    expect(problemsOf({ answer: { ...analysis, verdict } })[0]).toContain(`verdict "${verdict}"`);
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
    });
    expect(quality.analysis).toMatchObject({ timelineEvents: 2, iocs: 3 });
    expect(quality.proposals).toMatchObject([{ offer: 'first' }, { offer: 're_offer' }]);
    expect(quality.defend_actions).toStrictEqual({
      isolate: 'not_run',
      kill_process: 'ran',
      suspend_process: 'not_run',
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
    });
    expect(quality.analysis.verdict).toBe('unreadable');
    expect(quality.proposals).toBe('unreadable');
    expect(quality.investigation_status).toBe('unreadable');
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
