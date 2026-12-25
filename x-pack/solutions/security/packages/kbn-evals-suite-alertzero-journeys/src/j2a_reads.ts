/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  asObject,
  poll,
  proposalsOfInvestigation,
  readExecutionWithOutput,
  readStepOutput,
  REVIEW_WORKFLOW_ID,
  runsOf,
  type ChainTrace,
  type SpaceArgs,
} from '@kbn/alertzero-journey-harness';
import type { EsClient } from '@kbn/scout';
import type { AttackRecord, ProposalRecord, ReviewRead, SeededAlertRecord } from './j2a_quality';

const READ_TIMEOUT_MS = 30_000;
const UNREADABLE = 'unreadable';

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/**
 * What each review run held, and the Investigations they opened. Like every read here, a failure is
 * added to `errors` and never thrown, so the run record is still written.
 */
export const readReviews = async (space: SpaceArgs, trace: ChainTrace, errors: string[]) => {
  const reviewReads = new Map<string, ReviewRead>();
  const investigationIds = new Set<string>();
  for (const { executionId } of runsOf(trace, REVIEW_WORKFLOW_ID)) {
    try {
      const review = await poll(
        `execution ${executionId} to be readable`,
        () => readExecutionWithOutput(space, executionId),
        { timeoutMs: READ_TIMEOUT_MS }
      );
      const analysis = readStepOutput(review, 'resolve_analysis');
      const read: ReviewRead = {
        verdict: text(analysis?.verdict),
        summary: text(analysis?.summary_markdown),
        rationale: text(analysis?.rationale_markdown),
        attack_id: text(asObject(review.context?.inputs)?.attack_discovery_id),
      };
      reviewReads.set(executionId, read);
      if (read.verdict === undefined || read.attack_id === undefined) {
        errors.push(`review ${executionId}: no verdict or attack id`);
      }
      const id = readStepOutput(review, 'resolve_investigation_id')?.investigation_id;
      if (typeof id === 'string') investigationIds.add(id);
    } catch (error) {
      errors.push(`review ${executionId}: ${String(error)}`);
    }
  }
  return { reviewReads, investigationIds };
};

/** The persisted discoveries, or undefined when the index cannot be read. */
export const readAttacks = async (
  esClient: EsClient,
  spaceId: string,
  seededAlertIds: readonly string[],
  errors: string[]
): Promise<AttackRecord[] | undefined> => {
  try {
    const response = await esClient.search<Record<string, unknown>>({
      index: `.adhoc.alerts-security.attack.discovery.alerts-${spaceId}`,
      ignore_unavailable: true,
      allow_no_indices: true,
      size: 100,
    });
    return response.hits.hits.map(({ _id, _source: source }) => {
      const id = String(_id);
      const title = text(source?.['kibana.alert.attack_discovery.title']);
      const status = text(source?.['kibana.alert.workflow_status']);
      const alertIds = source?.['kibana.alert.attack_discovery.alert_ids'];
      if (title === undefined || status === undefined || !Array.isArray(alertIds)) {
        errors.push(`attack ${id}: title, status or alert ids missing`);
      }
      return {
        id,
        title: title ?? UNREADABLE,
        status: status ?? UNREADABLE,
        covered_seeded_alert_ids: Array.isArray(alertIds)
          ? seededAlertIds.filter((alertId) => alertIds.includes(alertId))
          : UNREADABLE,
      };
    });
  } catch (error) {
    errors.push(`attacks: ${String(error)}`);
    return undefined;
  }
};

/** How many batches a generation run fanned out to. Throws when its output does not say. */
export const readBatchCount = async (space: SpaceArgs, executionId: string): Promise<number> => {
  const generation = await poll(
    `execution ${executionId} to be readable`,
    () => readExecutionWithOutput(space, executionId),
    { timeoutMs: READ_TIMEOUT_MS }
  );
  const total = readStepOutput(generation, 'generate_batches')?.total;
  if (typeof total !== 'number') {
    throw new Error(`generation ${executionId}: no batch count`);
  }
  return total;
};

/** Every proposal of the space with its final status, or undefined when they cannot be listed. */
export const readProposals = async (
  space: SpaceArgs,
  errors: string[]
): Promise<ProposalRecord[] | undefined> => {
  try {
    const proposals = await poll('the proposals', () => proposalsOfInvestigation(space), {
      timeoutMs: READ_TIMEOUT_MS,
    });
    return proposals.map(({ id, actionWorkflowId, status }) => ({
      id,
      action_workflow_id: actionWorkflowId ?? null,
      status,
    }));
  } catch (error) {
    errors.push(`proposals: ${String(error)}`);
    return undefined;
  }
};

/** The final workflow status of each seeded alert, or undefined when the index cannot be read. */
export const readSeededAlerts = async (
  esClient: EsClient,
  spaceId: string,
  alertIds: readonly string[],
  errors: string[]
): Promise<SeededAlertRecord[] | undefined> => {
  try {
    const response = await esClient.search<Record<string, unknown>>({
      index: `.alerts-security.alerts-${spaceId}`,
      size: alertIds.length,
      query: { ids: { values: [...alertIds] } },
    });
    return alertIds.map((id) => {
      const hit = response.hits.hits.find(({ _id }) => _id === id);
      const status = text(hit?._source?.['kibana.alert.workflow_status']);
      if (status === undefined) errors.push(`alert ${id}: no workflow status`);
      return { id, workflow_status: status ?? UNREADABLE };
    });
  } catch (error) {
    errors.push(`seeded alerts: ${String(error)}`);
    return undefined;
  }
};
