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
  ALERTS_INDEX_PATTERN,
  assertJourney,
  checkCompleteness,
  decide,
  incidentTag,
  isChainSettled,
  isComplete,
  poll,
  PROPOSAL_GATE_WORKFLOW_ID,
  proposalsOfInvestigation,
  readChain,
  readExecutionWithOutput,
  readLaterTicks,
  readStepOutput,
  realModel,
  runsOf,
  SUMMARY_WORKFLOW_ID,
  withWorker,
  writeRunRecord,
  type ChainTrace,
} from '@kbn/alertzero-journey-harness';
import {
  ALERTZERO_BALANCED_INFERENCE_FEATURE_ID,
  ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID,
  SYSTEM_SECURITY_WORKER_DETECTION_RULE_TUNING_ID,
} from '@kbn/alertzero-common';
import { evaluate, tags } from '../src/evaluate';
import { recordingFailedRun, type JourneyTrace } from '../src/failed_run_record';
import {
  changesMatching,
  changeTypeOf,
  expectedActionOf,
  J4_TEST_TIMEOUT_MS,
  J4_TIME_BUDGET,
  j4Problems,
  j4Quality,
  type J4Result,
  type RuleState,
} from '../src/j4_quality';
import {
  createRule,
  deleteRule,
  previewProcesses,
  readExceptionItems,
  readRule,
} from '../src/j4_rule';
import { eventsIndexOf, j4Seed, RULE_FROM, RULE_INTERVAL, RULE_QUERY } from '../src/j4_seed';
import { resolvePricing } from '../src/pricing';
import { readSummaryRuns } from '../src/summary_runs';
import { addSummaryUsage } from '../src/token_usage';

const WORKER_ID = SYSTEM_SECURITY_WORKER_DETECTION_RULE_TUNING_ID;
// Inlined: Playwright's esbuild cannot load the managed YAML behind @kbn/workflows/managed.
const TUNING_SWEEP_WORKFLOW_ID = 'system-security-rule-tuning-worker';
const TUNING_REVIEW_WORKFLOW_ID = 'system-security-rule-tuning-review';
const ABORT_STALE_WORKFLOW_ID = 'system-security-rule-abort-stale-proposals';
const CREATE_PROPOSAL_WORKFLOW_ID = 'system-create-alertzero-proposal';
// The review's diagnosis runs on the balanced feature, the investigation summary on the efficient.
const FEATURE_IDS = [
  ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID,
  ALERTZERO_BALANCED_INFERENCE_FEATURE_ID,
] as const;
const RUN_RECORD_DIR =
  process.env.ALERTZERO_JOURNEY_RUN_RECORD_DIR ?? path.join(os.tmpdir(), 'az-journeys');

evaluate.describe(
  'AlertZero journey J4 - Rule tuning from false positives',
  { tag: tags.stateful.classic },
  () => {
    evaluate(
      'noisy_rule_tuned: diagnoses the rule on a real model and applies the change it proposes',
      async ({ journeySpace, esClient, log }) => {
        evaluate.setTimeout(J4_TEST_TIMEOUT_MS);
        const milestones: Record<string, string> = {};
        const space = await journeySpace({
          prefix: 'eval-j4',
          featureIds: FEATURE_IDS,
          indexPatterns: [ALERTS_INDEX_PATTERN],
        });
        const { spaceId } = space;
        const seed = j4Seed();
        const eventsIndex = eventsIndexOf(spaceId);
        const alertsAlias = `.alerts-security.alerts-${spaceId}`;
        const gitSha =
          process.env.BUILDKITE_COMMIT ??
          execSync('git rev-parse HEAD', { cwd: __dirname }).toString().trim();
        const model = realModel({ connectorId: space.connectorId, modelId: space.inferenceId });
        const pricing = resolvePricing(space.inferenceId);
        const recordInput = () => ({
          dir: RUN_RECORD_DIR,
          journey: 'j4_rule_tuning',
          scenarioId: 'noisy_rule_tuned',
          incidentId: spaceId,
          gitSha,
          modelPins: { ...model.pins, features: FEATURE_IDS.join(',') },
          milestones,
          pricePerMTokens: pricing.pricePerMTokens,
          quality: { pricing: pricing.record },
        });

        const ruleName = `${spaceId}-rule`;

        const journeyRun = async ({ keep, guard, recorded }: JourneyTrace) => {
          const rule: RuleState = await createRule(space, {
            rule_id: ruleName,
            name: ruleName,
            description: 'Alerts on every started process.',
            type: 'query',
            language: 'kuery',
            query: RULE_QUERY,
            index: [eventsIndex],
            severity: 'medium',
            risk_score: 40,
            interval: RULE_INTERVAL,
            from: RULE_FROM,
            enabled: true,
          });
          // A write before the rule's first run installed the alias would make a plain index.
          await poll(
            `the alerts alias of space ${spaceId}`,
            async () =>
              (await esClient.indices.existsAlias({ name: alertsAlias })) ? true : undefined,
            { timeoutMs: J4_TIME_BUDGET.alertsAliasMs }
          );
          const events = await esClient.bulk({
            index: eventsIndex,
            refresh: 'wait_for',
            operations: seed.events.flatMap((document) => [{ create: {} }, document]),
          });
          expect(events.errors, 'the source events are indexed').toBe(false);
          const alerts = await esClient.bulk({
            index: alertsAlias,
            refresh: 'wait_for',
            operations: seed
              .alerts({
                spaceId,
                rule: {
                  id: rule.id,
                  ruleId: rule.rule_id,
                  name: rule.name,
                  revision: rule.revision,
                },
                tags: [incidentTag(spaceId)],
              })
              .flatMap(({ id, document }) => [{ create: { _id: id } }, document]),
          });
          expect(alerts.errors, 'the false positives are indexed').toBe(false);

          const readErrors: string[] = [];
          const read = async <T>(what: string, fn: () => Promise<T>): Promise<T | undefined> => {
            try {
              return await fn();
            } catch (error) {
              readErrors.push(`${what}: ${String(error)}`);
              return undefined;
            }
          };
          const control = await read('the preview of the seeded rule', () =>
            previewProcesses(space, esClient, rule, seed.newestAlertAt)
          );
          milestones.seeded = new Date().toISOString();

          const approved: string[] = [];
          const dismissed: string[] = [];
          const decisionErrors: string[] = [];
          // The one investigation the review opens, once it has.
          const conversations: string[] = [];
          const followed = await withWorker(
            {
              ...space,
              workerId: WORKER_ID,
              autonomy: 'assisted',
              timeoutMs: J4_TIME_BUDGET.firstExecutionMs,
              settleTimeoutMs: J4_TIME_BUDGET.teardownSettleMs,
            },
            guard(async (worker: { executionId: string }) => {
              const proposalDeadline = Date.now() + J4_TIME_BUDGET.proposalMs;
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
                    const [review] = runsOf(trace, TUNING_REVIEW_WORKFLOW_ID);
                    if (review && conversations.length === 0) {
                      const execution = await readExecutionWithOutput(space, review.executionId);
                      const found =
                        execution &&
                        readStepOutput(execution, 'find_or_create_investigation')
                          ?.investigationConversationId;
                      if (typeof found === 'string') {
                        conversations.push(found);
                      }
                    }
                    const [conversationId] = conversations;
                    if (conversationId) {
                      const proposals =
                        (await proposalsOfInvestigation({ ...space, conversationId })) ?? [];
                      const undecided = proposals.filter(
                        ({ id, status }) =>
                          status === 'pending' && ![...approved, ...dismissed].includes(id)
                      );
                      for (const { id } of undecided) {
                        // One approval: a re-offer is dismissed so the chain can end.
                        const action = approved.length === 0 ? 'approve' : 'dismiss';
                        await decide({ ...space, proposalId: id, action });
                        (action === 'approve' ? approved : dismissed).push(id);
                        settleDeadline = Date.now() + J4_TIME_BUDGET.chainSettleMs;
                        milestones.decided = new Date().toISOString();
                      }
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
                    J4_TIME_BUDGET.proposalMs +
                    J4_TIME_BUDGET.decisionMs +
                    J4_TIME_BUDGET.chainSettleMs,
                }
              );
            })
          );
          milestones.chain_followed = new Date().toISOString();

          const [reviewRun] = runsOf(followed, TUNING_REVIEW_WORKFLOW_ID);
          const review =
            reviewRun &&
            (await read('the review run', () =>
              readExecutionWithOutput(space, reviewRun.executionId)
            ));
          const diagnosis = review
            ? readStepOutput(review, 'diagnose_rule')?.structured_output
            : undefined;
          const [conversationId] = conversations;
          const proposals = conversationId
            ? await read('the proposals', () =>
                proposalsOfInvestigation({ ...space, conversationId })
              )
            : undefined;
          const ruleAfter = await read('the rule', () => readRule(space, rule.id));
          const exceptionItems =
            ruleAfter &&
            (await read('the exception items', () => readExceptionItems(space, ruleAfter)));
          const after =
            ruleAfter && changesMatching(changeTypeOf(diagnosis))
              ? await read('the preview of the changed rule', () =>
                  previewProcesses(space, esClient, ruleAfter, seed.newestAlertAt)
                )
              : undefined;
          const summaryRuns = await read(SUMMARY_WORKFLOW_ID, () =>
            readSummaryRuns(space, String(milestones.seeded), J4_TIME_BUDGET.summaryMs)
          );

          const result: J4Result = {
            diagnosis,
            proposal: proposals?.find(({ id }) => approved.includes(id)),
            runs: followed.nodes,
            ruleBefore: rule,
            ruleAfter,
            exceptionItems,
            control,
            after,
          };
          const actionId = expectedActionOf(changeTypeOf(diagnosis));
          const journey = assertJourney(followed, {
            reached: [
              WORKER_ID,
              TUNING_SWEEP_WORKFLOW_ID,
              ABORT_STALE_WORKFLOW_ID,
              TUNING_REVIEW_WORKFLOW_ID,
              CREATE_PROPOSAL_WORKFLOW_ID,
              PROPOSAL_GATE_WORKFLOW_ID,
              ...(actionId ? [actionId] : []),
            ],
          });
          // What the model did comes first, so a failure says it before the workflows it cost.
          const problems = [...j4Problems(result), ...journey.problems];

          const summary = await addSummaryUsage({
            esClient,
            runs: summaryRuns,
            spaceId,
            since: String(milestones.seeded),
            model: space.inferenceId,
            price: pricing.pricePerMTokens,
          });
          const ticks = await read('the later worker ticks', () =>
            readLaterTicks(space, followed, { timeoutMs: J4_TIME_BUDGET.laterTicksMs })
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
                ...j4Quality(result, review && readStepOutput(review, 'record_preview_outcome')),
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
          await deleteRule(space, ruleName);
          await esClient.indices.deleteDataStream({ name: eventsIndex }, { ignore: [404] });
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
        }
      }
    );
  }
);
