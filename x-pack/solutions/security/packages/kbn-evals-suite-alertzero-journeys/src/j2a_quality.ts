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

/** A value the run could not be read for: never to be taken as "none" or "not exercised". */
export type Unreadable = 'unreadable';

export interface ReviewRecord {
  execution_id: string;
  parent_workflow_id: string;
  started_at: string;
  verdict: string;
  attack_id: string;
  summary: CappedText | Unreadable;
  /** null when the review held none: a failed analysis has no rationale. */
  rationale: CappedText | null | Unreadable;
}

/** Model text kept in the run record, cut at `MAX_TEXT_LENGTH`. */
export interface CappedText {
  text: string;
  truncated: boolean;
}

/** What one review run held, as far as it could be read. */
export interface ReviewRead {
  verdict?: string;
  attack_id?: string;
  summary?: string;
  rationale?: string;
}

export interface AttackRecord {
  id: string;
  title: string;
  status: string;
  covered_seeded_alert_ids: string[] | Unreadable;
}

export interface ProposalRecord {
  id: string;
  action_workflow_id: string | null;
  status: string;
}

export interface SeededAlertRecord {
  id: string;
  workflow_status: string;
}

export interface J2aQuality {
  attack_count: number | Unreadable;
  attach: 'exercised' | 'not_exercised' | Unreadable;
  second_review_from_attach: boolean;
  reviews: ReviewRecord[];
  attacks: AttackRecord[] | Unreadable;
  proposals: ProposalRecord[] | Unreadable;
  seeded_alerts: SeededAlertRecord[] | Unreadable;
  /** `failed` is the review's fallback for an analysis that did not run through, not a verdict. */
  outcome:
    | 'true_positive'
    | 'false_positive'
    | 'inconclusive'
    | 'failed'
    | 'no_attack'
    | Unreadable;
}

export const MAX_TEXT_LENGTH = 2_000;

export const capped = (text: string): CappedText => ({
  text: text.slice(0, MAX_TEXT_LENGTH),
  truncated: text.length > MAX_TEXT_LENGTH,
});

const rationaleOf = (read: ReviewRead | undefined): ReviewRecord['rationale'] => {
  if (read?.verdict === undefined) return 'unreadable';
  return read.rationale ? capped(read.rationale) : null;
};

const nodeById = (trace: ChainTrace, id: string | undefined): ChainNode | undefined =>
  id === undefined ? undefined : trace.nodes.find(({ executionId }) => executionId === id);

const outcomeOf = (
  attackCount: J2aQuality['attack_count'],
  reviews: readonly ReviewRecord[]
): J2aQuality['outcome'] => {
  const has = (verdict: string) => reviews.some((review) => review.verdict === verdict);
  // A false positive is known whatever else could not be read.
  if (has('false_positive')) return 'false_positive';
  if (attackCount === 0 && reviews.length === 0) return 'no_attack';
  if (attackCount === 'unreadable' || reviews.length === 0 || has('unreadable')) {
    return 'unreadable';
  }
  if (has('true_positive')) return 'true_positive';
  return has('failed') ? 'failed' : 'inconclusive';
};

/** True when a review in the chain was started by the attach workflow. */
export const hasSecondReviewFromAttach = (trace: ChainTrace): boolean =>
  trace.nodes.some(
    ({ workflowId, parentExecutionId }) =>
      workflowId === REVIEW_WORKFLOW_ID &&
      nodeById(trace, parentExecutionId)?.workflowId === ATTACH_WORKFLOW_ID
  );

/**
 * What the run did. `attacks`, `proposals` and `seededAlerts` are undefined when their read failed;
 * `reviewReads` holds what each review run's `resolve_analysis` step and inputs say.
 */
export const j2aQuality = ({
  trace,
  attacks,
  reviewReads,
  proposals,
  seededAlerts,
}: {
  trace: ChainTrace;
  attacks: AttackRecord[] | undefined;
  reviewReads: ReadonlyMap<string, ReviewRead>;
  proposals: ProposalRecord[] | undefined;
  seededAlerts: SeededAlertRecord[] | undefined;
}): J2aQuality => {
  const reviews = trace.nodes
    .filter(({ workflowId }) => workflowId === REVIEW_WORKFLOW_ID)
    .map((node): ReviewRecord => {
      const read = reviewReads.get(node.executionId);
      return {
        execution_id: node.executionId,
        parent_workflow_id: nodeById(trace, node.parentExecutionId)?.workflowId ?? 'unreadable',
        started_at: node.startedAt ?? 'unreadable',
        verdict: read?.verdict ?? 'unreadable',
        attack_id: read?.attack_id ?? 'unreadable',
        summary: read?.summary === undefined ? 'unreadable' : capped(read.summary),
        rationale: rationaleOf(read),
      };
    });
  const attached = trace.nodes.some(({ workflowId }) => workflowId === ATTACH_WORKFLOW_ID);
  // Only a completed runner has dispatched everything it was going to.
  const dispatched = trace.nodes.some(
    ({ workflowId, status }) => workflowId === RUNNER_WORKFLOW_ID && status === 'completed'
  );
  const attackCount = attacks?.length ?? 'unreadable';
  let attach: J2aQuality['attach'] = 'unreadable';
  if (attached) attach = 'exercised';
  else if (dispatched) attach = 'not_exercised';
  return {
    attack_count: attackCount,
    attach,
    second_review_from_attach: hasSecondReviewFromAttach(trace),
    reviews,
    attacks: attacks ?? 'unreadable',
    proposals: proposals ?? 'unreadable',
    seeded_alerts: seededAlerts ?? 'unreadable',
    outcome: outcomeOf(attackCount, reviews),
  };
};

/** True when a completed handoff action run descends from a completed proposal gate run. */
export const hasHandoffBehindGate = (trace: ChainTrace): boolean =>
  trace.nodes
    .filter(
      ({ workflowId, status }) =>
        workflowId === HANDOFF_ACTION_WORKFLOW_ID && status === 'completed'
    )
    .some((action) => {
      let ancestor = nodeById(trace, action.parentExecutionId);
      for (let depth = 0; ancestor && depth < trace.nodes.length; depth++) {
        if (ancestor.workflowId === PROPOSAL_GATE_WORKFLOW_ID) {
          return ancestor.status === 'completed';
        }
        ancestor = nodeById(trace, ancestor.parentExecutionId);
      }
      return false;
    });

const quoted = (reviews: readonly ReviewRecord[]): string =>
  reviews.map(({ execution_id: id, verdict }) => `${id}: "${verdict}"`).join(', ');

/** Why the run is not the true-positive journey, or undefined when its verdicts allow a pass. */
export const j2aVerdictFailure = ({ outcome, reviews }: J2aQuality): string | undefined => {
  switch (outcome) {
    case 'true_positive':
      return undefined;
    case 'no_attack':
      return 'No attack found: generation persisted no Attack Discovery, so nothing was reviewed';
    case 'false_positive':
      return `The model judged the intrusion a false positive (${quoted(reviews)}); ${
        reviews.some(({ verdict }) => verdict === 'true_positive')
          ? 'the handoff was not checked'
          : 'the handoff was not exercised'
      }`;
    case 'failed':
      return `The analysis failed, so the model gave no verdict (${quoted(reviews)})`;
    case 'inconclusive':
      return `No review reached true_positive (${quoted(reviews)})`;
    default:
      return `The attacks or a review verdict could not be read (${
        quoted(reviews) || 'no review run'
      })`;
  }
};

export const SECOND_REVIEW_NOTE =
  'Attach started a second review because the first review had already closed the Investigation (known product finding, not a model error)';

/** Runs the journey, and names a second review first in whatever it fails with. */
export const namingSecondReview = async (
  hasSecondReview: () => boolean,
  journey: () => Promise<void>
): Promise<void> => {
  try {
    await journey();
  } catch (error) {
    if (!hasSecondReview()) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${SECOND_REVIEW_NOTE}.\n${message}`, { cause: error });
  }
};
