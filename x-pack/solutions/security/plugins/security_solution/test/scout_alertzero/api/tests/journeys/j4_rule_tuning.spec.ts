/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import os from 'os';
import path from 'path';
import { expect } from '@kbn/scout-security/api';
import type { EsClient } from '@kbn/scout-security';
import type { LlmProxy } from '@kbn/ftr-llm-proxy';
import { ExecutionStatus, isTerminalStatus, type WorkflowExecutionDto } from '@kbn/workflows';
import {
  assertJourney,
  decide,
  findRunStartedAfter,
  incidentTag,
  poll,
  proposalsFor,
  PUBLIC_API_HEADERS,
  readChain,
  runsOf,
  scriptedReview,
  withWorker,
  writeRunRecord,
  type ChainTrace,
  type JourneyVerdict,
  type SpaceArgs,
  type StructuredAnswerPicker,
} from '@kbn/alertzero-journey-harness';
import { SYSTEM_SECURITY_WORKER_DETECTION_RULE_TUNING_ID } from '@kbn/alertzero-common';
import {
  apiTest,
  APPLIED_TAG,
  deleteSpaceAlertsIndex,
  DISMISSED_TAG,
  enableAlertZeroInSpace,
  EXCEPTION_ENTRY,
  EXCEPTION_PROPOSAL,
  getPlaywrightTagsFor,
  NARROWED_QUERY,
  OVERBROAD_QUERY,
  pinModelToProxy,
  QUERY_PROPOSAL,
  readRule,
  readRuleExceptionItems,
  runCleanupSteps,
  seedRuleWithFalsePositives,
  startReviewHarness,
  tuningCleanUpSteps,
  waitForAlertTag,
  type SeededRule,
} from '../../fixtures';

const WORKER_ID = SYSTEM_SECURITY_WORKER_DETECTION_RULE_TUNING_ID;
// Inlined: Playwright's esbuild cannot load the managed YAML behind @kbn/workflows/managed.
const TUNING_SWEEP_WORKFLOW_ID = 'system-security-rule-tuning-worker';
const TUNING_REVIEW_WORKFLOW_ID = 'system-security-rule-tuning-review';
const ABORT_STALE_WORKFLOW_ID = 'system-security-rule-abort-stale-proposals';
const RULE_PREVIEW_WORKFLOW_ID = 'system-security-rule-preview';
const CREATE_PROPOSAL_WORKFLOW_ID = 'system-create-alertzero-proposal';
const JOURNAL_NOTE_WORKFLOW_ID = 'system-alertzero-journal-note';
const EDIT_RULE_ACTION_WORKFLOW_ID = 'system-alertzero-action-edit-rule';
const ADD_EXCEPTION_ACTION_WORKFLOW_ID = 'system-alertzero-action-add-rule-exception';

/** Workflows every case with a proposal runs before the analyst decides. */
const TO_THE_GATE = [
  WORKER_ID,
  TUNING_SWEEP_WORKFLOW_ID,
  TUNING_REVIEW_WORKFLOW_ID,
  ABORT_STALE_WORKFLOW_ID,
  RULE_PREVIEW_WORKFLOW_ID,
  CREATE_PROPOSAL_WORKFLOW_ID,
] as const;
const ACTIONS = [EDIT_RULE_ACTION_WORKFLOW_ID, ADD_EXCEPTION_ACTION_WORKFLOW_ID] as const;

const TEST_TIMEOUT_MS = 300_000;
/** From the worker's PATCH to the review parking on its gate, or ending without a proposal. */
const GATE_TIMEOUT_MS = 180_000;
/** From the decision to the last run of the chain ending. */
const SETTLE_TIMEOUT_MS = 120_000;
const RUN_RECORD_DIR = path.join(os.tmpdir(), 'az-journey-j4');

/** The status text of every run of one workflow, for failure messages. */
const statusesOf = (trace: ChainTrace, workflowId: string): string =>
  runsOf(trace, workflowId)
    .map(({ status }) => status)
    .join(', ') || 'did not run';

/**
 * The J4 journey: the Rule Tuning worker starts on its schedule, its sweep aborts stale proposals
 * and harvests the rule's closed false positives into one review, the review diagnoses the rule on
 * a scripted model and previews the change, the proposal waits at its gate, and the analyst's
 * decision settles it. An approved action is started by the gate the review is parked on, so it
 * is part of the chain the worker's first execution started.
 *
 * Each case has its own space with one rule, so the sweep opens exactly one review. The false
 * positives carry the journey's incident tag, and the proposal tags them back, so the proposal is
 * found through the incident rather than through the review.
 */
apiTest.describe(
  'J4 rule tuning - edit rule journey',
  // Local only: the scripted model listens on the loopback of the test runner, which a Kibana on
  // Elastic Cloud cannot reach.
  { tag: [...getPlaywrightTagsFor('stateful', 'classic', 'local')] },
  () => {
    let adminHeaders: Record<string, string>;
    let llmProxy: LlmProxy | undefined;
    let stopHarness: (() => void) | undefined;

    /** The proxy `beforeAll` started. A failed `beforeAll` fails the tests before this runs. */
    const startedProxy = (): LlmProxy => {
      if (!llmProxy) {
        throw new Error('The LLM proxy did not start');
      }
      return llmProxy;
    };

    apiTest.beforeAll(async ({ samlAuth, log }) => {
      const harness = await startReviewHarness({ samlAuth, log });
      adminHeaders = harness.adminHeaders;
      llmProxy = harness.proxy;
      stopHarness = harness.stop;
    });

    apiTest.afterAll(() => {
      stopHarness?.();
    });

    interface CaseFixtures {
      apiClient: SpaceArgs['apiClient'];
      apiServices: {
        spaces: {
          create: (args: { id: string; name: string }) => Promise<unknown>;
          delete: (id: string) => Promise<unknown>;
        };
      };
      esClient: EsClient;
      log: Parameters<typeof startReviewHarness>[0]['log'];
    }

    interface CaseResult {
      trace: ChainTrace;
      verdict: JourneyVerdict;
      rule: SeededRule;
      space: SpaceArgs;
      proposalId: string | undefined;
      /** The review's execution with its step outcomes, or undefined when the review never ran. */
      review: WorkflowExecutionDto | undefined;
    }

    interface CaseInput {
      fixtures: CaseFixtures;
      name: string;
      /** What the seeded rule alerts on. */
      query?: string;
      /** How many closed false positives the rule is seeded with. Defaults to the fixture's 10. */
      falsePositives?: number;
      /** What the scripted model answers to the diagnosis. */
      pickStructuredAnswer: StructuredAnswerPicker;
      /** The analyst's decision at the tuning gate. Absent: the case decides nothing. */
      decision?: 'approve' | 'dismiss';
      /** What the chain must have run and completed by the end. */
      reached: readonly string[];
      /** What the chain must not have run. */
      skipped?: readonly string[];
      /** What the case checks once the chain ended. */
      check: (result: CaseResult) => Promise<void>;
    }

    /** The review's execution with its step outcomes, for a check on how it ended. */
    const readReview = async (
      space: SpaceArgs,
      trace: ChainTrace
    ): Promise<WorkflowExecutionDto | undefined> => {
      const review = runsOf(trace, TUNING_REVIEW_WORKFLOW_ID)[0];
      if (!review) {
        return undefined;
      }
      const response = await space.apiClient.get<WorkflowExecutionDto>(
        `/s/${space.spaceId}/api/workflows/executions/${review.executionId}?includeOutput=true`,
        {
          headers: { ...space.headers, ...PUBLIC_API_HEADERS },
          responseType: 'json',
        }
      );
      expect(response.statusCode, `Read the review execution ${review.executionId}`).toBe(200);
      return response.body;
    };

    const runJourneyCase = async ({
      fixtures,
      name,
      query = OVERBROAD_QUERY,
      falsePositives,
      pickStructuredAnswer,
      decision,
      reached,
      skipped = [],
      check,
    }: CaseInput): Promise<void> => {
      const { apiClient, apiServices, esClient, log } = fixtures;
      const spaceId = `scout-journey-j4-${name}-${Date.now()}`;
      const space: SpaceArgs = { apiClient, headers: adminHeaders, spaceId };
      const ruleName = `${spaceId}-rule`;
      const milestones: Record<string, string> = {};
      // The journey's incident is the rule's closed false positives, found by the tag they carry.
      const incidentId = spaceId;
      // The proxy is started once for the suite; the scripted model is per case, so each case
      // answers with its own diagnosis.
      const proxy = startedProxy();
      const journey = scriptedReview({ proxy, log });
      let stopModel: (() => void) | undefined;

      try {
        await apiServices.spaces.create({ id: spaceId, name: spaceId });
        await enableAlertZeroInSpace(space);
        await pinModelToProxy({ ...space, proxyPort: proxy.getPort() });
        stopModel = journey.start(pickStructuredAnswer);
        milestones.model_started = new Date().toISOString();

        const rule = await seedRuleWithFalsePositives({
          ...space,
          esClient,
          name: ruleName,
          query,
          alertTags: [incidentTag(incidentId)],
          falsePositiveCount: falsePositives,
        });
        milestones.seeded = new Date().toISOString();

        const outcome = await withWorker(
          { ...space, workerId: WORKER_ID, autonomy: 'assisted' },
          async (worker) => {
            milestones.worker_started = new Date().toISOString();

            // The worker starts its sweep with `workflow.executeAsync`, so the sweep is a run of
            // its own with no parent link: the chain the journey follows is rooted at the sweep,
            // and the worker's run is recorded as what started it.
            const sweep = await poll(
              `the worker to start a ${TUNING_SWEEP_WORKFLOW_ID} sweep`,
              () =>
                findRunStartedAfter({
                  ...space,
                  workflowId: TUNING_SWEEP_WORKFLOW_ID,
                  since: Date.parse(milestones.worker_started) - 1_000,
                }),
              { timeoutMs: GATE_TIMEOUT_MS, onPoll: journey.onPoll }
            );
            milestones.sweep_started = new Date().toISOString();
            const readJourney = async (): Promise<ChainTrace | undefined> => {
              // The worker's run, then the sweep's chain: the worker started the sweep, and the
              // API has no parent link for it, so the trace records it that way.
              const workerChain = await readChain({
                ...space,
                rootExecutionId: worker.executionId,
              });
              const chain = await readChain({ ...space, rootExecutionId: sweep.executionId });
              return workerChain && chain
                ? {
                    rootExecutionId: sweep.executionId,
                    nodes: [...workerChain.nodes, ...chain.nodes],
                  }
                : undefined;
            };

            // A review parked at its gate is `waiting_for_child` on its gate's run, so an open
            // status does not tell it apart from a review still diagnosing. What does is the
            // proposal: the gate is reached once the review's proposal tags the incident. A
            // review that ended without one (too few false positives, a rejected model answer)
            // leaves the chain settled instead.
            const reviewAtGateOrEnded = async (): Promise<ChainTrace | undefined> => {
              const current = await readJourney();
              if (!current) {
                return undefined;
              }
              const settled =
                current.nodes.length > 0 &&
                current.nodes.every(({ status }) => isTerminalStatus(status));
              if (settled) {
                return current;
              }
              return (await proposalsFor({ esClient, spaceId, incidentId })).length > 0
                ? current
                : undefined;
            };
            await poll(`the review to reach its gate or end`, reviewAtGateOrEnded, {
              timeoutMs: GATE_TIMEOUT_MS,
              onPoll: journey.onPoll,
            });
            milestones.review_parked_or_ended = new Date().toISOString();

            let proposalId: string | undefined;
            if (decision) {
              const proposals = await proposalsFor({ esClient, spaceId, incidentId });
              expect(proposals, 'the proposal is found through the incident').toHaveLength(1);
              proposalId = proposals[0].proposalId;
              await decide({ ...space, proposalId, action: decision });
              milestones.decided = new Date().toISOString();
            }

            const trace = await poll(
              `the journey's chain to settle`,
              async () => {
                const current = await readJourney();
                return current?.nodes.every(({ status }) => isTerminalStatus(status))
                  ? current
                  : undefined;
              },
              {
                timeoutMs: SETTLE_TIMEOUT_MS,
                onPoll: journey.onPoll,
              }
            );

            milestones.chain_settled = new Date().toISOString();
            const verdict = assertJourney(trace, { reached, skipped });
            await writeRunRecord(trace, verdict, {
              dir: RUN_RECORD_DIR,
              journey: 'j4_rule_tuning',
              scenarioId: name,
              incidentId,
              gitSha: process.env.BUILDKITE_COMMIT ?? 'local',
              modelPins: { model: 'scripted' },
              milestones,
              // The status of every run per workflow, for the journey's workflow table.
              quality: {
                statuses: Object.fromEntries(
                  [...new Set(trace.nodes.map(({ workflowId }) => workflowId))].map((id) => [
                    id,
                    statusesOf(trace, id),
                  ])
                ),
              },
            });
            return { trace, verdict, proposalId };
          }
        );

        journey.verifyModelCalls();
        // The worker's run is kept as the first node, with the sweep's chain below it.
        expect(outcome.trace.nodes[0]?.workflowId).toBe(WORKER_ID);
        await check({
          trace: outcome.trace,
          verdict: outcome.verdict,
          rule,
          space,
          proposalId: outcome.proposalId,
          review: await readReview(space, outcome.trace),
        });
      } finally {
        stopModel?.();
        await runCleanupSteps([
          ...tuningCleanUpSteps({ ...space, esClient, ruleName }),
          { name: 'the space alerts index', run: () => deleteSpaceAlertsIndex(esClient, spaceId) },
          { name: `the space ${spaceId}`, run: () => apiServices.spaces.delete(spaceId) },
        ]);
      }
    };

    apiTest(
      'approving a query proposal runs the edit-rule action and narrows the rule',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        await runJourneyCase({
          fixtures: { apiClient, apiServices, esClient, log },
          name: 'query-approve',
          pickStructuredAnswer: () => ({ response: QUERY_PROPOSAL }),
          decision: 'approve',
          reached: [...TO_THE_GATE, EDIT_RULE_ACTION_WORKFLOW_ID],
          skipped: [ADD_EXCEPTION_ACTION_WORKFLOW_ID, JOURNAL_NOTE_WORKFLOW_ID],
          check: async ({ verdict, trace, rule, space }) => {
            expect(verdict.passed, verdict.problems.join('; ')).toBe(true);
            expect(statusesOf(trace, EDIT_RULE_ACTION_WORKFLOW_ID)).toBe('completed');
            const after = await readRule({ ...space, id: rule.id });
            expect(after.query).toBe(NARROWED_QUERY);
            expect(after.revision).toBe(rule.revision + 1);
            const alertTags = await waitForAlertTag(
              esClient,
              space.spaceId,
              rule.ruleId,
              APPLIED_TAG
            );
            expect(alertTags.flat()).not.toContain(DISMISSED_TAG);
          },
        });
      }
    );

    apiTest(
      'approving an exception proposal runs the add-exception action and adds the exception',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        await runJourneyCase({
          fixtures: { apiClient, apiServices, esClient, log },
          name: 'exception-approve',
          pickStructuredAnswer: () => ({ response: EXCEPTION_PROPOSAL }),
          decision: 'approve',
          reached: [...TO_THE_GATE, ADD_EXCEPTION_ACTION_WORKFLOW_ID],
          skipped: [EDIT_RULE_ACTION_WORKFLOW_ID, JOURNAL_NOTE_WORKFLOW_ID],
          check: async ({ verdict, space, rule }) => {
            expect(verdict.passed, verdict.problems.join('; ')).toBe(true);
            const after = await readRule({ ...space, id: rule.id });
            const items = await readRuleExceptionItems({ ...space, rule: after });
            expect(items).toHaveLength(1);
            expect(items[0].entries).toStrictEqual([EXCEPTION_ENTRY]);
            const alertTags = await waitForAlertTag(
              esClient,
              space.spaceId,
              rule.ruleId,
              APPLIED_TAG
            );
            expect(alertTags.flat()).not.toContain(DISMISSED_TAG);
          },
        });
      }
    );

    apiTest(
      'dismissing the proposal runs no action and leaves the rule unchanged',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        await runJourneyCase({
          fixtures: { apiClient, apiServices, esClient, log },
          name: 'dismiss',
          pickStructuredAnswer: () => ({ response: QUERY_PROPOSAL }),
          decision: 'dismiss',
          reached: [...TO_THE_GATE],
          skipped: [...ACTIONS, JOURNAL_NOTE_WORKFLOW_ID],
          check: async ({ verdict, space, rule }) => {
            expect(verdict.passed, verdict.problems.join('; ')).toBe(true);
            const after = await readRule({ ...space, id: rule.id });
            expect(after.query).toBe(OVERBROAD_QUERY);
            expect(after.revision).toBe(rule.revision);
            const alertTags = await waitForAlertTag(
              esClient,
              space.spaceId,
              rule.ruleId,
              DISMISSED_TAG
            );
            expect(alertTags.flat()).not.toContain(APPLIED_TAG);
          },
        });
      }
    );

    apiTest(
      'a rule without enough false positives starts no review and no proposal',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        await runJourneyCase({
          fixtures: { apiClient, apiServices, esClient, log },
          name: 'benign',
          // Below the worker's minimum of 10 closed false positives: the sweep finds no candidate.
          falsePositives: 2,
          pickStructuredAnswer: () => undefined,
          reached: [WORKER_ID, TUNING_SWEEP_WORKFLOW_ID, ABORT_STALE_WORKFLOW_ID],
          skipped: [
            TUNING_REVIEW_WORKFLOW_ID,
            RULE_PREVIEW_WORKFLOW_ID,
            CREATE_PROPOSAL_WORKFLOW_ID,
            ...ACTIONS,
          ],
          check: async ({ verdict, proposalId, space }) => {
            expect(verdict.passed, verdict.problems.join('; ')).toBe(true);
            expect(proposalId).toBeUndefined();
            // No proposal was raised, so no alert of the incident carries a proposal tag.
            const tagged = await esClient.search({
              index: `.alerts-security.alerts-${space.spaceId}`,
              size: 100,
              query: { prefix: { 'kibana.alert.workflow_tags': 'az:proposal:' } },
            });
            expect(tagged.hits.hits).toHaveLength(0);
          },
        });
      }
    );

    apiTest(
      'an invalid model answer raises no proposal and the review fails closed',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        await runJourneyCase({
          fixtures: { apiClient, apiServices, esClient, log },
          name: 'invalid-output',
          // `change_type` outside the schema: the diagnosis step rejects the answer.
          pickStructuredAnswer: () => ({
            response: { ...QUERY_PROPOSAL, change_type: 'block_list' },
          }),
          reached: [
            WORKER_ID,
            TUNING_SWEEP_WORKFLOW_ID,
            ABORT_STALE_WORKFLOW_ID,
            TUNING_REVIEW_WORKFLOW_ID,
          ],
          skipped: [CREATE_PROPOSAL_WORKFLOW_ID, ...ACTIONS, JOURNAL_NOTE_WORKFLOW_ID],
          check: async ({ verdict, review, proposalId, space }) => {
            expect(verdict.passed, verdict.problems.join('; ')).toBe(true);
            expect(proposalId).toBeUndefined();
            // No proposal was raised, so no alert of the incident carries a proposal tag.
            const tagged = await esClient.search({
              index: `.alerts-security.alerts-${space.spaceId}`,
              size: 100,
              query: { prefix: { 'kibana.alert.workflow_tags': 'az:proposal:' } },
            });
            expect(tagged.hits.hits).toHaveLength(0);
            // The review fails closed: the diagnosis step is failed and no proposal is raised;
            // the review itself ends on its fallback so the analyst is told why.
            const diagnosis = review?.stepExecutions.find(
              ({ stepId }) => stepId === 'diagnose_rule'
            );
            expect(diagnosis?.status, 'the diagnosis step failed').toBe(ExecutionStatus.FAILED);
            expect(review?.status).toBe(ExecutionStatus.COMPLETED);
          },
        });
      }
    );
  }
);
