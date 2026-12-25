/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { capped, type CappedText } from './j2a_quality';
import {
  failedDefendProblems,
  nextDecisions,
  type Decision,
  type FailedRun,
  type J2bProposal,
  type RunOutcome,
} from './j2b_quality';

export interface HuntProposal extends J2bProposal {
  conversationId?: string;
}

export interface HuntBehavior {
  techniqueId: string;
  evidenceQuote: CappedText;
  esql: CappedText;
  executed: boolean;
  rowCount: number;
  hit: boolean;
  inconclusiveReason?: string;
  hosts: string[];
  hostsTruncated: boolean;
}

/** What `system-security-hunt-execute` answered. */
export interface HuntAnswer {
  status: string;
  headline: CappedText;
  reason?: CappedText;
  tier2Invoked: boolean;
  coverageGaps: unknown[];
  behaviors: HuntBehavior[];
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Reads the hunt's output; `unreadable` when its run has none. */
export const readHunt = (output: unknown): HuntAnswer | 'unreadable' => {
  const hunt = record(output);
  if (typeof hunt.status !== 'string') return 'unreadable';
  return {
    status: hunt.status,
    headline: capped(text(hunt.headline)),
    ...(typeof hunt.reason === 'string' ? { reason: capped(hunt.reason) } : {}),
    tier2Invoked: hunt.tier2_invoked === true,
    coverageGaps: list(hunt.coverage_gaps).slice(0, 20),
    behaviors: list(hunt.behaviors).map((value) => {
      const behavior = record(value);
      const execution = record(behavior.execution);
      return {
        techniqueId: text(behavior.technique_id),
        evidenceQuote: capped(text(behavior.evidence_quote)),
        esql: capped(text(behavior.validated_esql)),
        executed: execution.executed === true,
        rowCount: typeof execution.row_count === 'number' ? execution.row_count : 0,
        hit: execution.hit === true,
        ...(typeof execution.inconclusive_reason === 'string'
          ? { inconclusiveReason: execution.inconclusive_reason }
          : {}),
        hosts: list(behavior.affected_hosts).map(text).filter(Boolean).slice(0, 20),
        hostsTruncated: behavior.affected_hosts_truncated === true,
      };
    }),
  };
};

/**
 * J2b's answers, except that the hunt's own proposal is approved: containment is approved up to the
 * cap and the re-offer of a failed action is dismissed.
 */
export const nextHuntDecisions = (args: Parameters<typeof nextDecisions>[0]): Decision[] =>
  nextDecisions(args).map((decision) =>
    decision.kind === 'other' ? { ...decision, action: 'approve' } : decision
  );

const describeAnswer = (hunt: HuntAnswer): string =>
  JSON.stringify({
    status: hunt.status,
    headline: hunt.headline.text,
    reason: hunt.reason?.text,
    coverage_gaps: hunt.coverageGaps,
    behaviors: hunt.behaviors.map(({ techniqueId, esql, rowCount, hit, hosts }) => ({
      techniqueId,
      esql: esql.text,
      rowCount,
      hit,
      hosts,
    })),
  });

const behaviorProblems = (hunt: HuntAnswer, seededHost: string): string[] => {
  const quoted = `the hunt answered ${describeAnswer(hunt)}`;
  if (!hunt.tier2Invoked) {
    return [`behavior hunting was not exercised: Tier 2 was not invoked; ${quoted}`];
  }
  const executed = hunt.behaviors.filter((behavior) => behavior.executed);
  if (executed.length === 0) {
    return [`behavior hunting was not exercised: no behavior query ran; ${quoted}`];
  }
  if (!executed.some(({ hit, hosts }) => hit && hosts.includes(seededHost))) {
    return [`no behavior query hit the seeded host ${seededHost}; ${quoted}`];
  }
  return [];
};

/** Why J3 does not pass on what the model hunted and what ran, one line per reason. */
export const j3Problems = ({
  hunt,
  seededHost,
  runs,
  failedDefendRuns,
  proposals,
  approvedProposalIds,
  investigationId,
}: {
  hunt: HuntAnswer | 'unreadable';
  seededHost: string;
  runs: readonly RunOutcome[];
  failedDefendRuns: readonly FailedRun[];
  proposals: readonly HuntProposal[] | undefined;
  approvedProposalIds: readonly string[];
  investigationId: string | undefined;
}): string[] => {
  const problems =
    hunt === 'unreadable'
      ? ['behavior hunting was not exercised: the hunt output is unreadable']
      : behaviorProblems(hunt, seededHost);
  for (const { executionId, workflowId, status } of runs) {
    if (
      ['failed', 'timed_out', 'cancelled'].includes(status) &&
      !failedDefendRuns.some((run) => run.executionId === executionId)
    ) {
      problems.push(`${workflowId} run ${executionId} ${status}, and it is not a defend action`);
    }
  }
  if (!proposals) {
    return [...problems, 'the proposals are unreadable'];
  }
  const approved = proposals.filter(({ id }) => approvedProposalIds.includes(id));
  if (!approved.some(({ conversationId }) => conversationId === investigationId)) {
    problems.push('approval was not exercised: no proposal of the Investigation was approved');
  }
  return [...problems, ...failedDefendProblems(failedDefendRuns, approved)];
};
