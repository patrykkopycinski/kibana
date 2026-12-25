/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { execSync } from 'child_process';
import os from 'os';
import path from 'path';
import { expect } from '@playwright/test';
import {
  assertJourney,
  checkCompleteness,
  decide,
  enableContextEngineInSpace,
  GAP_INDICATOR_INDEX,
  gapEventsIndex,
  gapIndicatorId,
  isChainSettled,
  isComplete,
  poll,
  preparePrebuiltCatalogue,
  proposalsOfInvestigation,
  readChain,
  readExecutionWithOutput,
  readGapStatus,
  readLaterTicks,
  readStepOutput,
  realModel,
  runsOf,
  SUMMARY_WORKFLOW_ID,
  withWorker,
  writeCoverageGap,
  writeRunRecord,
  type ChainTrace,
} from '@kbn/alertzero-journey-harness';
import {
  ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID,
  ALERTZERO_FRONTIER_INFERENCE_FEATURE_ID,
  SYSTEM_SECURITY_WORKER_DETECTION_RULE_COVERAGE_ID,
} from '@kbn/alertzero-common';
import { evaluate, tags } from '../src/evaluate';
import { recordingFailedRun, type JourneyTrace } from '../src/failed_run_record';
import { deleteRule } from '../src/j4_rule';
import {
  COVERAGE_REVIEW_WORKFLOW_ID,
  CREATE_RULE_ACTION_ID,
  draftedQueryOf,
  J5_TEST_TIMEOUT_MS,
  J5_TIME_BUDGET,
  j5Problems,
  j5Quality,
  j5ReachedWorkflows,
  RULE_CREATION_WORKFLOW_ID,
  verdictOf,
  type J5Result,
  type MatchCheck,
} from '../src/j5_quality';
import { countEvents, matchQuery, readSpaceRules } from '../src/j5_reads';
import { j5Seed } from '../src/j5_seed';
import { resolvePricing } from '../src/pricing';
import { readSummaryRuns } from '../src/summary_runs';
import { addSummaryUsage } from '../src/token_usage';

const WORKER_ID = SYSTEM_SECURITY_WORKER_DETECTION_RULE_COVERAGE_ID;
// The coverage check runs on the efficient feature and the rule draft on the frontier one.
const FEATURE_IDS = [
  ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID,
  ALERTZERO_FRONTIER_INFERENCE_FEATURE_ID,
] as const;
const RUN_RECORD_DIR =
  process.env.ALERTZERO_JOURNEY_RUN_RECORD_DIR ?? path.join(os.tmpdir(), 'az-journeys');

evaluate.describe(
  'AlertZero journey J5 - Coverage gap to a new rule',
  { tag: tags.stateful.classic },
  () => {
    evaluate(
      'uncovered_gap_new_rule: checks coverage on a real model, drafts a rule and creates it',
      async ({ journeySpace, esClient, fetch, log }) => {
        evaluate.setTimeout(J5_TEST_TIMEOUT_MS);
        const milestones: Record<string, string> = {};
        const space = await journeySpace({
          prefix: 'eval-j5',
          featureIds: FEATURE_IDS,
          indexPatterns: ['logs-*'],
        });
        const { spaceId } = space;
        // Before anything is seeded: without a catalogue "no coverage" proves nothing.
        const catalogue = await preparePrebuiltCatalogue({ fetch, log, spaceId });
        const eventsIndex = gapEventsIndex(spaceId);
        const indicatorId = gapIndicatorId(spaceId);
        const seed = j5Seed(spaceId, eventsIndex);
        const gitSha =
          process.env.BUILDKITE_COMMIT ??
          execSync('git rev-parse HEAD', { cwd: __dirname }).toString().trim();
        const model = realModel({ connectorId: space.connectorId, modelId: space.inferenceId });
        const pricing = resolvePricing(space.inferenceId);
        const recordInput = () => ({
          dir: RUN_RECORD_DIR,
          journey: 'j5_coverage',
          scenarioId: 'uncovered_gap_new_rule',
          incidentId: spaceId,
          gitSha,
          modelPins: { ...model.pins, features: FEATURE_IDS.join(',') },
          milestones,
          pricePerMTokens: pricing.pricePerMTokens,
          quality: { pricing: pricing.record, prebuilt_catalogue: catalogue },
        });

        const journeyRun = async ({ keep, guard, recorded }: JourneyTrace) => {
          await enableContextEngineInSpace(space);
          const events = await esClient.bulk({
            index: eventsIndex,
            refresh: 'wait_for',
            operations: [...seed.malicious, ...seed.benign].flatMap(({ id, document }) => [
              { create: { _id: id } },
              document,
            ]),
          });
          expect(events.errors, 'the source events are indexed').toBe(false);
          await writeCoverageGap({
            esClient,
            spaceId,
            indicatorId,
            ...seed.indicator,
            timeoutMs: J5_TIME_BUDGET.elserMs,
          });
          milestones.seeded = new Date().toISOString();

          const readErrors: string[] = [];
          const read = async <T>(what: string, fn: () => Promise<T>): Promise<T | undefined> => {
            try {
              return await fn();
            } catch (error) {
              readErrors.push(`${what}: ${String(error)}`);
              return undefined;
            }
          };
          const approved: string[] = [];
          const dismissed: string[] = [];
          const decisionErrors: string[] = [];
          const followed = await withWorker(
            {
              ...space,
              workerId: WORKER_ID,
              autonomy: 'assisted',
              timeoutMs: J5_TIME_BUDGET.firstExecutionMs,
              settleTimeoutMs: J5_TIME_BUDGET.teardownSettleMs,
            },
            guard(async (worker: { executionId: string }) => {
              const proposalDeadline = Date.now() + J5_TIME_BUDGET.proposalMs;
              let settleDeadline: number | undefined;
              const shortReadCounts = new Map<string, number>();
              return poll(
                `the chain of ${worker.executionId} to be readable`,
                async () => {
                  const chain = await readChain({
                    ...space,
                    rootExecutionId: worker.executionId,
                    shortReadCounts,
                  });
                  if (!chain) return undefined;
                  // The worker's own workflow is per space; the journey records the worker id.
                  const trace: ChainTrace = {
                    ...chain,
                    nodes: chain.nodes.map((node) =>
                      node.executionId === worker.executionId
                        ? { ...node, workflowId: WORKER_ID }
                        : node
                    ),
                  };
                  keep(trace);
                  try {
                    // The space is new, so every proposal in it is this review's.
                    const proposals = (await proposalsOfInvestigation(space)) ?? [];
                    const undecided = proposals.filter(
                      ({ id, status }) =>
                        status === 'pending' && ![...approved, ...dismissed].includes(id)
                    );
                    for (const { id, actionWorkflowId } of undecided) {
                      // Only the new rule is approved; anything else is dismissed to end the chain.
                      const action =
                        actionWorkflowId === CREATE_RULE_ACTION_ID && approved.length === 0
                          ? 'approve'
                          : 'dismiss';
                      await decide({ ...space, proposalId: id, action });
                      (action === 'approve' ? approved : dismissed).push(id);
                      settleDeadline = Date.now() + J5_TIME_BUDGET.chainSettleMs;
                      milestones.decided = new Date().toISOString();
                    }
                  } catch (error) {
                    // Kept for the record; the verdict then names what did not run.
                    decisionErrors.push(String(error));
                  }
                  const overdue = Date.now() > (settleDeadline ?? proposalDeadline);
                  return isChainSettled(trace) || overdue ? trace : undefined;
                },
                // Past the deadlines only an unreadable chain is left to wait for.
                {
                  timeoutMs:
                    J5_TIME_BUDGET.proposalMs +
                    J5_TIME_BUDGET.decisionMs +
                    J5_TIME_BUDGET.chainSettleMs,
                }
              );
            })
          );
          milestones.chain_followed = new Date().toISOString();

          const executionOf = async (workflowId: string) => {
            const [run] = runsOf(followed, workflowId);
            return run
              ? read(`the run of ${workflowId}`, () =>
                  readExecutionWithOutput(space, run.executionId)
                )
              : undefined;
          };
          const review = await executionOf(COVERAGE_REVIEW_WORKFLOW_ID);
          const creation = await executionOf(RULE_CREATION_WORKFLOW_ID);
          const verdict = review && readStepOutput(review, 'coverage_check')?.structured_output;
          const draft = creation && readStepOutput(creation, 'draft_creation')?.structured_output;
          const proposals = await read('the proposals', () => proposalsOfInvestigation(space));

          const query = draftedQueryOf(draft);
          let match: MatchCheck | undefined;
          if (query) {
            const maliciousIds = seed.malicious.map(({ id }) => id);
            const count = await read('the seeded events', () =>
              countEvents(esClient, eventsIndex, maliciousIds)
            );
            match = { seeded: count ?? 0, expected: maliciousIds.length };
            try {
              match.malicious = await matchQuery(esClient, query, maliciousIds);
              match.perId = {};
              for (const id of maliciousIds) {
                match.perId[id] = await matchQuery(esClient, query, [id]);
              }
              match.none = await matchQuery(esClient, query, ['no-such-event']);
              match.benign = await matchQuery(
                esClient,
                query,
                seed.benign.map(({ id }) => id)
              );
            } catch (error) {
              // A query that does not run is the model's failure, not the test's.
              match.error = String(error);
            }
          }
          const summaryRuns = await read(SUMMARY_WORKFLOW_ID, () =>
            readSummaryRuns(space, String(milestones.seeded), J5_TIME_BUDGET.summaryMs)
          );

          const result: J5Result = {
            verdict,
            draft,
            preview: creation && readStepOutput(creation, 'preview_creation'),
            proposal: proposals?.find(({ id }) => approved.includes(id)),
            runs: followed.nodes,
            rules: await read('the rules', () => readSpaceRules(space)),
            gapStatus: await read('the gap', () => readGapStatus(esClient, indicatorId)),
            match,
            catalogue,
          };
          const journey = assertJourney(followed, {
            reached: j5ReachedWorkflows(verdictOf(verdict)),
          });
          // What the model did comes first, so a failure says it before the workflows it cost.
          const problems = [...j5Problems(result), ...journey.problems];

          const summary = await addSummaryUsage({
            esClient,
            runs: summaryRuns,
            spaceId,
            since: String(milestones.seeded),
            model: space.inferenceId,
            price: pricing.pricePerMTokens,
          });
          const ticks = await read('the later worker ticks', () =>
            readLaterTicks(space, followed, {
              timeoutMs: J5_TIME_BUDGET.laterTicksMs,
              onUnfinished: (message) => readErrors.push(`later worker ticks: ${message}`),
            })
          );
          const nodes = [...followed.nodes, ...(ticks ?? []), ...summary.nodes];
          const completeness = await checkCompleteness(space, nodes);
          // The summary runs cost money too, so the record holds them; the verdict does not.
          const { file } = await writeRunRecord(
            { ...followed, nodes },
            { ...journey, problems, passed: problems.length === 0 },
            {
              ...recordInput(),
              completeness,
              sharedUsage: summary.sharedUsage,
              partialTrace: summary.partialTrace,
              quality: {
                summary_usage: summary.record,
                ...j5Quality(result),
                pricing: pricing.record,
                proposals_approved: approved,
                proposals_dismissed: dismissed,
                decision_errors: decisionErrors,
                read_errors: readErrors,
                summary_runs: summaryRuns?.map(({ status }) => status) ?? 'unreadable',
              },
            }
          );
          recorded();
          log.info(`Run record: ${file}`);

          expect(problems).toStrictEqual([]);
          expect(decisionErrors).toStrictEqual([]);
          expect(readErrors).toStrictEqual([]);
          expect(isComplete(completeness), JSON.stringify(completeness)).toBe(true);
          const ran = summaryRuns?.filter(({ status }) => status !== 'cancelled') ?? [];
          expect(ran.map(({ status }) => status)).toStrictEqual(ran.map(() => 'completed'));
        };

        try {
          await recordingFailedRun(
            { input: recordInput, completeness: (nodes) => checkCompleteness(space, nodes), log },
            journeyRun
          );
        } finally {
          // A failing step is logged: it must not skip the others or hide the journey's own error.
          const cleanUp = async (what: string, fn: () => Promise<unknown>) => {
            try {
              await fn();
            } catch (error) {
              log.warning(`Cleanup of ${what} failed: ${String(error)}`);
            }
          };
          // The space cleanup removes a rule's saved object, but not its task or API key.
          await cleanUp('the rules', async () => {
            for (const { rule_id: ruleId } of await readSpaceRules(space)) {
              await cleanUp(`the rule ${ruleId}`, () => deleteRule(space, ruleId));
            }
          });
          await cleanUp('the gap indicator', () =>
            esClient.delete(
              { index: GAP_INDICATOR_INDEX, id: indicatorId, refresh: 'wait_for' },
              { ignore: [404] }
            )
          );
          await cleanUp('the events data stream', () =>
            esClient.indices.deleteDataStream({ name: eventsIndex }, { ignore: [404] })
          );
          await cleanUp('the preview alerts', async () => {
            // Resolved by name: wildcard deletes are refused by default.
            const preview = Object.keys(
              await esClient.indices.get({
                index: `.preview.alerts-security.alerts-${spaceId}`,
                ignore_unavailable: true,
              })
            );
            if (preview.length > 0) {
              await esClient.indices.delete({ index: preview });
            }
          });
        }
      }
    );
  }
);
