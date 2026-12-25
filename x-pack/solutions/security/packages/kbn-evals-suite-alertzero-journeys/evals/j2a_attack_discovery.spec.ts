/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { execSync } from 'child_process';
import { randomUUID } from 'crypto';
import os from 'os';
import path from 'path';
import { expect } from '@playwright/test';
import {
  ALERTS_INDEX_PATTERN,
  ANALYSIS_WORKFLOW_ID,
  assertJourney,
  decide,
  GENERATION_WORKFLOW_ID,
  isChainSettled,
  isTerminalRunStatus,
  J2A_FEATURE_IDS,
  poll,
  prepareGeneration,
  proposalsOfInvestigation,
  PUBLIC_API_HEADERS,
  readChain,
  readExecution,
  readInvestigation,
  realModel,
  REVIEW_WORKFLOW_ID,
  RUNNER_WORKFLOW_ID,
  runsOf,
  seedIncident,
  SUMMARY_WORKFLOW_ID,
  WORKER_ID,
  withWorker,
  writeRunRecord,
  type ChainNode,
  type SpaceArgs,
} from '@kbn/alertzero-journey-harness';
import type { EsClient } from '@kbn/scout';
import { evaluate, tags } from '../src/evaluate';
import { recordingFailedRun, type JourneyTrace } from '../src/failed_run_record';
import {
  hasHandoffBehindGate,
  hasSecondReviewFromAttach,
  j2aQuality,
  j2aVerdictFailure,
  namingSecondReview,
} from '../src/j2a_quality';
import {
  readAttacks,
  readBatchCount,
  readProposals,
  readReviews,
  readSeededAlerts,
} from '../src/j2a_reads';
import { j2aSeed, type EndpointEvent } from '../src/j2a_seed';
import { resolvePricing } from '../src/pricing';
import { addTokenUsage, GENERATION_USAGE } from '../src/token_usage';

const FIRST_EXECUTION_TIMEOUT_MS = 90_000;
/** A real model is slower than the scripted one, and this also covers the decisions. */
const CHAIN_TIMEOUT_MS = 15 * 60_000;
const SUMMARY_TIMEOUT_MS = 3 * 60_000;
const RUN_RECORD_DIR =
  process.env.ALERTZERO_JOURNEY_RUN_RECORD_DIR ?? path.join(os.tmpdir(), 'az-journeys');

const indexEvents = async (esClient: EsClient, events: readonly EndpointEvent[]) => {
  const bulk = await esClient.bulk({
    refresh: 'wait_for',
    operations: events.flatMap(({ index, id, document }) => [
      { create: { _index: index, _id: id } },
      document,
    ]),
  });
  expect(bulk.items.filter((item) => item.create?.error)).toStrictEqual([]);
};

/**
 * The `investigation_summary` runs since `since`: event-triggered, so outside the chain. Waits
 * until all ended and one was not cancelled, since each journal note cancels the one in progress.
 */
const readSummaryRuns = async (space: SpaceArgs, since: string): Promise<ChainNode[]> => {
  const ids = await poll(
    `${SUMMARY_WORKFLOW_ID} to end`,
    async () => {
      const response = await space.apiClient.get<{
        results?: Array<{ id: string; startedAt?: string; status: ChainNode['status'] }>;
      }>(`s/${space.spaceId}/api/workflows/workflow/${SUMMARY_WORKFLOW_ID}/executions`, {
        headers: { ...space.headers, ...PUBLIC_API_HEADERS },
        responseType: 'json',
      });
      if (response.statusCode !== 200) return undefined;
      const runs = (response.body.results ?? []).filter(
        ({ startedAt }) => startedAt !== undefined && Date.parse(startedAt) >= Date.parse(since)
      );
      const ended = runs.every(({ status }) => isTerminalRunStatus(status));
      return ended && runs.some(({ status }) => status !== 'cancelled')
        ? runs.map(({ id }) => id)
        : undefined;
    },
    { timeoutMs: SUMMARY_TIMEOUT_MS }
  );
  return Promise.all(
    ids.map(async (executionId) => {
      const run = await poll(
        `execution ${executionId} to be readable`,
        () => readExecution({ ...space, executionId }),
        { timeoutMs: 30_000 }
      );
      return {
        executionId,
        workflowId: SUMMARY_WORKFLOW_ID,
        status: run.status,
        startedAt: run.startedAt,
        usage: run.usage,
      };
    })
  );
};

evaluate.describe(
  'AlertZero journey J2a - Attack Discovery to handoff',
  { tag: tags.stateful.classic },
  () => {
    evaluate(
      'tp_approved_handoff: runs the chain on a real model and approves what it proposes',
      async ({ journeySpace, esClient, log }) => {
        const milestones: Record<string, string> = {};
        const space = await journeySpace({
          prefix: 'eval-j2a',
          featureIds: J2A_FEATURE_IDS,
          indexPatterns: [ALERTS_INDEX_PATTERN],
        });
        const { spaceId } = space;
        await prepareGeneration({ ...space, esClient });
        const seed = j2aSeed(randomUUID());
        let secondReview = false;
        let incidentId = 'not_seeded';
        const gitSha =
          process.env.BUILDKITE_COMMIT ??
          execSync('git rev-parse HEAD', { cwd: __dirname }).toString().trim();
        const model = realModel({ connectorId: space.connectorId, modelId: space.inferenceId });
        const pricing = resolvePricing(space.inferenceId);
        const recordInput = () => ({
          dir: RUN_RECORD_DIR,
          journey: 'j2a_attack_discovery',
          scenarioId: 'tp_approved_handoff',
          incidentId,
          gitSha,
          modelPins: { ...model.pins, features: J2A_FEATURE_IDS.join(',') },
          milestones,
          pricePerMTokens: pricing.pricePerMTokens,
          quality: { pricing: pricing.record },
        });

        const journeyRun = async ({ keep, guard, recorded }: JourneyTrace) => {
          await indexEvents(esClient, seed.events);
          const seeded = await seedIncident({ esClient, spaceId, alerts: seed.alerts });
          incidentId = seeded.incidentId;
          milestones.seeded = new Date().toISOString();

          const approved: string[] = [];
          const decisionErrors: string[] = [];
          const attempted = new Set<string>();
          const followed = await withWorker(
            { ...space, workerId: WORKER_ID, timeoutMs: FIRST_EXECUTION_TIMEOUT_MS },
            guard(async (worker: { executionId: string }) => {
              const deadline = Date.now() + CHAIN_TIMEOUT_MS;
              // Approves each proposal as it shows up. No reply is held back, so an attach may
              // find the Investigation already closed and start a second review: it is recorded.
              const shortReadCounts = new Map<string, number>();
              return poll(
                `the chain of ${worker.executionId} to be readable`,
                async () => {
                  const trace = await readChain({
                    ...space,
                    rootExecutionId: worker.executionId,
                    shortReadCounts,
                  });
                  if (!trace) return undefined;
                  keep(trace);
                  secondReview = hasSecondReviewFromAttach(trace);
                  if (runsOf(trace, REVIEW_WORKFLOW_ID).length > 0) {
                    try {
                      const listed = (await proposalsOfInvestigation(space)) ?? [];
                      for (const { id } of listed.filter((item) => !attempted.has(item.id))) {
                        attempted.add(id);
                        await decide({ ...space, proposalId: id, action: 'approve' });
                        approved.push(id);
                        milestones.decided = new Date().toISOString();
                      }
                    } catch (error) {
                      // Kept for the record; the verdict then names what did not run.
                      decisionErrors.push(String(error));
                    }
                  }
                  return isChainSettled(trace) || Date.now() > deadline ? trace : undefined;
                },
                { timeoutMs: CHAIN_TIMEOUT_MS + FIRST_EXECUTION_TIMEOUT_MS }
              );
            })
          );
          milestones.chain_followed = new Date().toISOString();

          const readErrors: string[] = [];
          const { reviewReads, investigationIds } = await readReviews(space, followed, readErrors);
          const quality = j2aQuality({
            trace: followed,
            reviewReads,
            attacks: await readAttacks(esClient, spaceId, seeded.alertIds, readErrors),
            proposals: await readProposals(space, readErrors),
            seededAlerts: await readSeededAlerts(esClient, spaceId, seeded.alertIds, readErrors),
          });

          let summaryRuns: ChainNode[] | undefined = [];
          const [firstReview] = runsOf(followed, REVIEW_WORKFLOW_ID);
          if (firstReview) {
            try {
              summaryRuns = await readSummaryRuns(
                space,
                firstReview.startedAt ?? milestones.seeded
              );
            } catch (error) {
              summaryRuns = undefined;
              readErrors.push(`${SUMMARY_WORKFLOW_ID}: ${String(error)}`);
            }
          }
          const investigations: unknown[] = [];
          for (const id of investigationIds) {
            try {
              const { metadata } = await readInvestigation(space, id);
              investigations.push({ id, metadata });
            } catch (error) {
              readErrors.push(`Investigation ${id}: ${String(error)}`);
            }
          }

          const floor = followed.nodes.find(
            ({ executionId }) => executionId === followed.rootExecutionId
          );
          const journey = assertJourney(followed, {
            reached: [
              String(floor?.workflowId),
              RUNNER_WORKFLOW_ID,
              GENERATION_WORKFLOW_ID,
              REVIEW_WORKFLOW_ID,
              ANALYSIS_WORKFLOW_ID,
            ],
          });
          const generation = await addTokenUsage({
            esClient,
            trace: followed,
            spaceId,
            since: milestones.seeded,
            model: space.inferenceId,
            source: GENERATION_USAGE,
            readBatches: ({ executionId }) => readBatchCount(space, executionId),
          });
          // The summary runs cost money too, so the record holds them; the verdict does not.
          const { file } = await writeRunRecord(
            { ...followed, nodes: [...generation.trace.nodes, ...(summaryRuns ?? [])] },
            journey,
            {
              ...recordInput(),
              quality: {
                ...quality,
                pricing: pricing.record,
                generation_usage: generation.record,
                proposals_approved: approved,
                decision_errors: decisionErrors,
                read_errors: readErrors,
                summary_runs: summaryRuns?.map(({ status }) => status) ?? 'unreadable',
                investigations,
              },
            }
          );
          recorded();
          log.info(`Run record: ${file}`);

          expect(followed.nodes.filter(({ status }) => status === 'failed')).toStrictEqual([]);
          const verdictFailure = j2aVerdictFailure(quality);
          if (verdictFailure) {
            throw new Error(verdictFailure);
          }
          expect(journey.problems).toStrictEqual([]);
          expect(hasHandoffBehindGate(followed), 'a handoff behind the proposal gate').toBe(true);
          expect(decisionErrors).toStrictEqual([]);
          expect(readErrors).toStrictEqual([]);
          const ran = summaryRuns?.filter(({ status }) => status !== 'cancelled') ?? [];
          expect(ran.map(({ status }) => status)).toStrictEqual(ran.map(() => 'completed'));
        };

        try {
          await namingSecondReview(
            () => secondReview,
            () => recordingFailedRun({ input: recordInput, log }, journeyRun)
          );
        } finally {
          await esClient.deleteByQuery({
            index: [...new Set(seed.events.map(({ index }) => index))],
            ignore_unavailable: true,
            refresh: true,
            query: { term: { 'host.id': seed.hostId } },
          });
        }
      }
    );
  }
);
