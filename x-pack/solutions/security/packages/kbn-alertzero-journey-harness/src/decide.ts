/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  PROPOSALS_INTERNAL_URL,
  type ApproveProposalRequest,
  type DismissProposalRequest,
  type ListProposalsResponse,
  type Proposal,
} from '@kbn/proposals-common';
import {
  expectStatus,
  INTERNAL_V1_HEADERS,
  isTransientStatus,
  poll,
  spaceUrl,
  type SpaceArgs,
} from './api';

/**
 * Every proposal of an investigation, or of the whole space without a conversation, or undefined
 * while the route answers a transient status. The review raises its proposal on the investigation
 * it opened, not on the alerts, so this is how a journey finds it.
 */
export const proposalsOfInvestigation = async ({
  apiClient,
  headers,
  spaceId,
  conversationId,
}: SpaceArgs & { conversationId?: string }): Promise<Proposal[] | undefined> => {
  const filter = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : '';
  const listed = await apiClient.get<ListProposalsResponse>(
    spaceUrl(`${PROPOSALS_INTERNAL_URL}${filter}`, spaceId),
    { headers: { ...headers, ...INTERNAL_V1_HEADERS }, responseType: 'json' }
  );
  if (isTransientStatus(listed.statusCode)) {
    return undefined;
  }
  expectStatus('List the proposals', listed);
  return listed.body.proposals;
};

/**
 * Approves or dismisses a proposal. The route answers 404 until the proposal index refreshes
 * after the create, 409 until the review has parked at its gate, and 500 while the primary of a
 * just created proposal index is unassigned, so the call retries on all three until `timeoutMs`.
 */
export const decide = async ({
  apiClient,
  headers,
  spaceId,
  proposalId,
  action,
  timeoutMs = 60_000,
}: SpaceArgs & {
  proposalId: string;
  action: 'approve' | 'dismiss';
  timeoutMs?: number;
}): Promise<void> => {
  const body: ApproveProposalRequest | DismissProposalRequest =
    action === 'approve' ? {} : { dismissReason: 'no_reason' };
  await poll(
    `proposal ${proposalId} to accept the ${action}`,
    async () => {
      const decided = await apiClient.post(
        spaceUrl(`${PROPOSALS_INTERNAL_URL}/${encodeURIComponent(proposalId)}/${action}`, spaceId),
        { headers: { ...headers, ...INTERNAL_V1_HEADERS }, responseType: 'json', body }
      );
      // The proposal is read through a search, so it is not found until its index refreshes.
      if (decided.statusCode === 404 || decided.statusCode === 409) {
        return undefined;
      }
      // The read failed before anything was written, so the decision is safe to send again.
      if (
        decided.statusCode === 500 &&
        JSON.stringify(decided.body).includes('no_shard_available_action_exception')
      ) {
        return undefined;
      }
      expectStatus(`${action} proposal ${proposalId}`, decided);
      return true;
    },
    { timeoutMs }
  );
};
