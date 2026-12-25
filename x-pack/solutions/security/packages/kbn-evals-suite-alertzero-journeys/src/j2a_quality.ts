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
}

export interface J2aQuality {
  attack_count: number | Unreadable;
  attach: 'exercised' | 'not_exercised' | Unreadable;
  second_review_from_attach: boolean;
  reviews: ReviewRecord[];
  outcome: 'true_positive' | 'false_positive' | 'inconclusive' | 'no_attack' | Unreadable;
}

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
  return has('true_positive') ? 'true_positive' : 'inconclusive';
};

/**
 * What the run did. `attackIds` are the persisted discoveries, `verdicts` the verdict each review
 * run's `resolve_analysis` step holds; a review without one is reported unreadable.
 */
export const j2aQuality = ({
  trace,
  attackIds,
  verdicts,
}: {
  trace: ChainTrace;
  attackIds: readonly string[] | undefined;
  verdicts: ReadonlyMap<string, string>;
}): J2aQuality => {
  const reviews = trace.nodes
    .filter(({ workflowId }) => workflowId === REVIEW_WORKFLOW_ID)
    .map((node): ReviewRecord => ({
      execution_id: node.executionId,
      parent_workflow_id: nodeById(trace, node.parentExecutionId)?.workflowId ?? 'unreadable',
      started_at: node.startedAt ?? 'unreadable',
      verdict: verdicts.get(node.executionId) ?? 'unreadable',
    }));
  const attached = trace.nodes.some(({ workflowId }) => workflowId === ATTACH_WORKFLOW_ID);
  // Only a completed runner has dispatched everything it was going to.
  const dispatched = trace.nodes.some(
    ({ workflowId, status }) => workflowId === RUNNER_WORKFLOW_ID && status === 'completed'
  );
  const attackCount = attackIds?.length ?? 'unreadable';
  let attach: J2aQuality['attach'] = 'unreadable';
  if (attached) attach = 'exercised';
  else if (dispatched) attach = 'not_exercised';
  return {
    attack_count: attackCount,
    attach,
    second_review_from_attach: reviews.some(
      ({ parent_workflow_id: parent }) => parent === ATTACH_WORKFLOW_ID
    ),
    reviews,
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
      return `The model judged the intrusion a false positive (${quoted(reviews)})`;
    case 'inconclusive':
      return `No review reached true_positive (${quoted(reviews)})`;
    default:
      return `The attacks or a review verdict could not be read (${
        quoted(reviews) || 'no review run'
      })`;
  }
};
