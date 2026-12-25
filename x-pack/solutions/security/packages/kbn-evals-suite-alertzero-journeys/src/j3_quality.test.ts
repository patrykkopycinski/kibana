/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { HUNT_IOC_IP } from '@kbn/alertzero-journey-harness';
import { MAX_APPROVALS, NO_AGENT_ERROR } from './j2b_quality';
import { j3Problems, nextHuntDecisions, readHunt, type HuntProposal } from './j3_quality';
import { j3Seed } from './j3_seed';

const HOST = 'fin-ws-1';

// The shape `system-security-hunt-execute` outputs, as hunt.yaml and tier2/types.ts declare it.
const behavior = ({ hit = true, hosts = [HOST], executed = true } = {}) => ({
  technique_id: 'T1105',
  evidence_quote: 'used certutil.exe to download a payload',
  validated_esql: 'FROM logs-* | WHERE process.command_line LIKE "*urlcache*"',
  execution: { executed, row_count: hit ? 1 : 0, hit },
  affected_hosts: hosts,
});

const output = (over: Record<string, unknown> = {}) => ({
  status: 'success',
  headline: 'Confirmed hit',
  tier2_invoked: true,
  coverage_gaps: [],
  behaviors: [behavior()],
  ...over,
});

const proposal = (over: Partial<HuntProposal> = {}): HuntProposal => ({
  id: 'p1',
  conversationId: 'inv',
  status: 'no_action',
  ...over,
});

const problemsOf = (
  huntOutput: unknown,
  over: Partial<Parameters<typeof j3Problems>[0]> = {}
): string[] =>
  j3Problems({
    hunt: readHunt(huntOutput),
    seededHost: HOST,
    runs: [{ executionId: 'e1', workflowId: 'w', status: 'completed' }],
    failedDefendRuns: [],
    proposals: [proposal()],
    approvedProposalIds: ['p1'],
    investigationId: 'inv',
    ...over,
  });

describe('j3Problems', () => {
  it('passes an executed query that hit the seeded host', () => {
    expect(problemsOf(output())).toStrictEqual([]);
  });

  it('does not fail a partial hunt, and keeps its coverage gaps', () => {
    const partial = output({ status: 'partial', coverage_gaps: [{ reason: 'quote_ungrounded' }] });
    expect(problemsOf(partial)).toStrictEqual([]);
    expect(readHunt(partial)).toMatchObject({ coverageGaps: [{ reason: 'quote_ungrounded' }] });
  });

  it.each([
    ['Tier 2 was not invoked', output({ tier2_invoked: false }), 'Tier 2 was not invoked'],
    ['no behaviors (the scripted answer)', output({ behaviors: [] }), 'no behavior query ran'],
    [
      'a behavior whose query did not run',
      output({ behaviors: [behavior({ executed: false })] }),
      'no behavior query ran',
    ],
    ['no hit', output({ behaviors: [behavior({ hit: false })] }), 'hit the seeded host'],
    [
      'a hit elsewhere',
      output({ behaviors: [behavior({ hosts: ['other'] })] }),
      'hit the seeded host',
    ],
  ])('fails on %s', (_name, huntOutput, reason) => {
    expect(problemsOf(huntOutput)).toStrictEqual([expect.stringContaining(reason)]);
    expect(problemsOf(huntOutput)[0]).toContain('Confirmed hit');
  });

  it('fails on an unreadable hunt', () => {
    expect(problemsOf(undefined)).toStrictEqual([expect.stringContaining('unreadable')]);
  });

  it('fails on a failed run that is not a defend action', () => {
    const runs = [{ executionId: 'e1', workflowId: 'w', status: 'failed' }];
    expect(problemsOf(output(), { runs })).toStrictEqual([
      'w run e1 failed, and it is not a defend action',
    ]);
  });

  it('accepts only a defend action an approval started and the missing agent stopped', () => {
    const run = { executionId: 'd1', workflowId: 'defend', status: 'failed' };
    const failed = { ...run, error: NO_AGENT_ERROR };
    const proposals = [proposal({ actionExecutionId: 'd1' })];
    const args = { runs: [run], failedDefendRuns: [failed], proposals };
    expect(problemsOf(output(), args)).toStrictEqual([]);
    expect(
      problemsOf(output(), { ...args, failedDefendRuns: [{ ...run, error: 'boom' }] })
    ).toStrictEqual(['defend failed for another reason: boom']);
  });

  it.each([
    ['unreadable proposals', { proposals: undefined }, 'unreadable'],
    ['nothing approved', { approvedProposalIds: [] }, 'approval was not exercised'],
    ['another Investigation', { investigationId: 'x' }, 'approval was not exercised'],
  ])('fails on %s', (_name, over, reason) => {
    expect(problemsOf(output(), over)).toStrictEqual([expect.stringContaining(reason)]);
  });
});

describe('nextHuntDecisions', () => {
  const decide = (proposals: HuntProposal[], over = {}) =>
    nextHuntDecisions({
      proposals,
      failedRunIds: [],
      containmentIds: ['isolate'],
      closeActionId: 'close',
      attempted: new Set<string>(),
      approvedCount: 0,
      ...over,
    }).map(({ proposalId, action }) => `${proposalId} ${action}`);

  it('approves the proposal of the hunt, once', () => {
    const pending = [proposal({ status: 'pending' }), proposal({ id: 'p2', status: 'pending' })];
    expect(decide(pending, { attempted: new Set(['p1']) })).toStrictEqual(['p2 approve']);
    expect(decide([proposal()])).toStrictEqual([]);
  });

  it('dismisses the re-offer of a failed action, and containment past the cap', () => {
    const proposals = [
      proposal({ actionExecutionId: 'd1', supersededBy: 'p2' }),
      proposal({ id: 'p2', status: 'pending', actionWorkflowId: 'isolate' }),
    ];
    expect(decide(proposals, { failedRunIds: ['d1'] })).toStrictEqual(['p2 dismiss']);
    const contained = [proposal({ status: 'pending', actionWorkflowId: 'isolate' })];
    expect(decide(contained)).toStrictEqual(['p1 approve']);
    expect(decide(contained, { approvedCount: MAX_APPROVALS })).toStrictEqual(['p1 dismiss']);
  });
});

describe('j3Seed', () => {
  const seed = j3Seed({ suffix: '1' });
  const commandsOf = (host: string) =>
    seed.events
      .map(
        ({ document }) => document as { host: { name: string }; process: Record<string, string> }
      )
      .filter(({ host: { name } }) => name === host)
      .map(({ process }) => process.command_line);

  it('writes in the report every command line of the seeded host, its name and the address', () => {
    expect(commandsOf(seed.seededHost)).toHaveLength(3);
    for (const value of [...commandsOf(seed.seededHost), seed.seededHost, HUNT_IOC_IP]) {
      expect(seed.body).toContain(value);
    }
  });

  it('keeps the benign events of the same programs out of the report, and the indicator in', () => {
    expect(commandsOf(seed.benignHost)).toHaveLength(3);
    for (const value of [...commandsOf(seed.benignHost), seed.benignHost]) {
      expect(seed.body).not.toContain(value);
    }
    expect(seed.report('space').document).toMatchObject({
      space_id: 'space',
      extracted: { iocs: [{ type: 'ip', value: HUNT_IOC_IP }] },
    });
  });
});
