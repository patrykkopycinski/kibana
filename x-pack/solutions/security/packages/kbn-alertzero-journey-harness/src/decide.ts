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
} from '@kbn/proposals-common';
import { expectStatus, INTERNAL_V1_HEADERS, poll, spaceUrl, type SpaceArgs } from './api';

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
