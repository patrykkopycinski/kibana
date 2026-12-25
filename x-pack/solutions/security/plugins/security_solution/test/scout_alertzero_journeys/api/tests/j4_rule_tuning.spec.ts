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
import {
  ExecutionStatus,
  type WorkflowExecutionDto,
  type WorkflowExecutionListDto,
} from '@kbn/workflows';
import {
  assertJourney,
  decide,
  incidentTag,
  isChainSettled,
  isTerminalRunStatus,
  poll,
  proposalsOfInvestigation,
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
  readInvestigationId,
  readRule,
  readRuleExceptionItems,
  runCleanupSteps,
  seedRuleWithFalsePositives,
  startReviewHarness,
  tuningCleanUpSteps,
  waitForAlertTag,
  type SeededRule,
} from '../../../scout_alertzero/api/fixtures';

const WORKER_ID = SYSTEM_SECURITY_WORKER_DETECTION_RULE_TUNING_ID;
// Inlined: Playwright's esbuild cannot load the managed YAML behind @kbn/workflows/managed.
const TUNING_SWEEP_WORKFLOW_ID = 'system-security-rule-tuning-worker';
const TUNING_REVIEW_WORKFLOW_ID = 'system-security-rule-tuning-review';
const ABORT_STALE_WORKFLOW_ID = 'system-security-rule-abort-stale-proposals';
const RULE_PREVIEW_WORKFLOW_ID = 'system-security-rule-preview';
const CREATE_PROPOSAL_WORKFLOW_ID = 'system-create-alertzero-proposal';
const JOURNAL_NOTE_WORKFLOW_ID = 'system-alertzero-journal-note';
const SUMMARY_WORKFLOW_ID = 'system-alertzero-investigation-summary';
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
/**
 * The teardown's own wait for the chain: a case leaves the worker only after its chain settled,
 * so the wait is one read, and this bounds the harness's default inside the test timeout.
 */
const TEARDOWN_SETTLE_TIMEOUT_MS = 30_000;
/** Between two reads of a chain while the review may be parking on its gate. */
const GATE_POLL_INTERVAL_MS = 1_000;
/** Between two reads of the summary runs. */
const SUMMARY_POLL_INTERVAL_MS = 3_000;
/** Where the run records go: `AZ_JOURNEY_RUN_RECORD_DIR`, or the tmp dir. */
const RUN_RECORD_DIR =
  process.env.AZ_JOURNEY_RUN_RECORD_DIR ?? path.join(os.tmpdir(), 'az-journey-j4');

/** Every outcome tag on the space's alerts. A case that decides nothing leaves none. */
const readAlertTags = async (esClient: EsClient, spaceId: string): Promise<string[]> => {
  const tagged = await esClient.search<{ 'kibana.alert.workflow_tags'?: string[] }>({
    index: `.alerts-security.alerts-${spaceId}`,
    size: 500,
    query: { prefix: { 'kibana.alert.workflow_tags': 'detection-watch:tuning-' } },
  });
  return tagged.hits.hits
    .flatMap(({ _source }) => _source?.['kibana.alert.workflow_tags'] ?? [])
    .filter((tag) => tag.startsWith('detection-watch:tuning-'));
};

/**
 * Waits for the investigation summary runs of the space. A conversation update starts them outside
 * the worker's chain, and they call the model, so the scripted model must outlive them.
 */
const waitForSummaryRuns = async (space: SpaceArgs, onPoll: () => void): Promise<void> => {
  let quietReads = 0;
  await poll(
    `the runs of ${SUMMARY_WORKFLOW_ID} to end`,
    async () => {
      const response = await space.apiClient.get<WorkflowExecutionListDto>(
        `/s/${space.spaceId}/api/workflows/workflow/${SUMMARY_WORKFLOW_ID}/executions`,
        { headers: { ...space.headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
      );
      expect(response.statusCode, `List the runs of ${SUMMARY_WORKFLOW_ID}`).toBe(200);
      const { results } = response.body;
      const quiet =
        results.length > 0 && results.every(({ status }) => isTerminalRunStatus(status));
      // Two quiet reads in a row, so a run the last conversation update has only just started is
      // seen.
      quietReads = quiet ? quietReads + 1 : 0;
      return quietReads >= 2 ? true : undefined;
    },
    { timeoutMs: SETTLE_TIMEOUT_MS, intervalMs: SUMMARY_POLL_INTERVAL_MS, onPoll }
  );
};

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
 * Each case has its own space with one rule, so the sweep opens exactly one review. The proposal
 * is found the way an analyst meets it: on the investigation the review opens. A case that
 * raises no proposal proves it by listing the investigation's (or the space's) proposals.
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
      /** The worker's first execution, the root of `trace`. */
      executionId: string;
      verdict: JourneyVerdict;
      rule: SeededRule;
      space: SpaceArgs;
      proposalId: string | undefined;
      /** The investigation the review opened, or undefined when no review ran. */
      conversationId: string | undefined;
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
      /** Workflows that must end failed: the review on an invalid model answer. */
      failedClosed?: readonly string[];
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
      failedClosed = [],
      check,
    }: CaseInput): Promise<void> => {
      const { apiClient, apiServices, esClient, log } = fixtures;
      const spaceId = `scout-journey-j4-${name}-${Date.now()}`;
      const space: SpaceArgs = { apiClient, headers: adminHeaders, spaceId };
      const ruleName = `${spaceId}-rule`;
      const milestones: Record<string, string> = {};
      // Set through a helper: the closures below read `milestones` across awaits, and a direct
      // `milestones.x = ...` after an await reads as a stale-state update.
      const milestone = (key: string): void => {
        milestones[key] = new Date().toISOString();
      };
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
        milestone('model_started');

        const rule = await seedRuleWithFalsePositives({
          ...space,
          esClient,
          name: ruleName,
          query,
          alertTags: [incidentTag(incidentId)],
          falsePositiveCount: falsePositives,
        });
        milestone('seeded');

        const outcome = await withWorker(
          {
            ...space,
            workerId: WORKER_ID,
            autonomy: 'assisted',
            settleTimeoutMs: TEARDOWN_SETTLE_TIMEOUT_MS,
            settleIntervalMs: GATE_POLL_INTERVAL_MS,
            log: (message) => log.info(message),
          },
          async (worker) => {
            milestone('worker_started');

            // The worker starts its sweep, the sweep its abort of stale proposals and each review
            // with `workflow.executeAsync`: readChain follows those children, so the journey's
            // trace is the chain of the worker's first execution. A worker's own workflow is
            // per space (`<worker id>-<space id>`); the journey records it under the worker id.
            const readJourney = async (): Promise<ChainTrace | undefined> => {
              const chain = await readChain({ ...space, rootExecutionId: worker.executionId });
              if (!chain) {
                return undefined;
              }
              const nodes = chain.nodes.map((node) =>
                node.executionId === worker.executionId ? { ...node, workflowId: WORKER_ID } : node
              );
              return { ...chain, nodes };
            };

            // A review parked at its gate is `waiting_for_child` on its gate's run, so an open
            // status does not tell it apart from a review still diagnosing. What does is the
            // proposal: the review raises it on the investigation it opened, not on the alerts.
            // A case that decides nothing waits for every run of the chain to end instead.
            let conversationId: string | undefined;
            const reviewAtGateOrEnded = async (): Promise<ChainTrace | undefined> => {
              const current = await readJourney();
              if (!current) {
                return undefined;
              }
              const review = runsOf(current, TUNING_REVIEW_WORKFLOW_ID)[0];
              if (review) {
                const execution = await readReview(space, current);
                conversationId = (execution && readInvestigationId(execution)) ?? conversationId;
              }
              if (decision && conversationId) {
                const proposals = await proposalsOfInvestigation({ ...space, conversationId });
                if (proposals?.some(({ status }) => status === 'pending')) {
                  return current;
                }
              }
              return !decision && isChainSettled(current) ? current : undefined;
            };
            await poll(`the review to reach its gate or end`, reviewAtGateOrEnded, {
              timeoutMs: GATE_TIMEOUT_MS,
              intervalMs: GATE_POLL_INTERVAL_MS,
              onPoll: journey.onPoll,
            });
            milestone('review_parked_or_ended');

            let proposalId: string | undefined;
            if (decision) {
              expect(conversationId, 'the review opened its investigation').toBeDefined();
              const proposals = await proposalsOfInvestigation({
                ...space,
                conversationId: conversationId ?? '',
              });
              const pending = proposals?.filter(({ status }) => status === 'pending') ?? [];
              expect(pending, "the proposal is found on the review's investigation").toHaveLength(
                1
              );
              proposalId = pending[0].id;
              await decide({ ...space, proposalId, action: decision });
              milestone('decided');
            }

            const trace = await poll(
              `the journey's chain to settle`,
              async () => {
                const current = await readJourney();
                return current && isChainSettled(current) ? current : undefined;
              },
              {
                timeoutMs: SETTLE_TIMEOUT_MS,
                onPoll: journey.onPoll,
              }
            );

            milestone('chain_settled');
            const verdict = assertJourney(trace, { reached, skipped, failedClosed });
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
            return { trace, verdict, proposalId, conversationId, executionId: worker.executionId };
          }
        );

        // No investigation, no summary: a case without a review has none to wait for.
        if (outcome.conversationId) {
          await waitForSummaryRuns(space, journey.onPoll);
        }
        journey.verifyModelCalls();
        // The chain is read from the worker's first execution, so it is the trace's root.
        expect(outcome.trace.rootExecutionId).toBe(outcome.executionId);
        await check({
          trace: outcome.trace,
          verdict: outcome.verdict,
          executionId: outcome.executionId,
          rule,
          space,
          proposalId: outcome.proposalId,
          conversationId: outcome.conversationId,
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
            expect(items[0].entries).toStrictEqual([
              expect.objectContaining({
                field: EXCEPTION_ENTRY.field,
                operator: 'included',
                type: 'match',
                value: EXCEPTION_ENTRY.value,
              }),
            ]);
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
          check: async ({ verdict, proposalId, conversationId, space }) => {
            expect(verdict.passed, verdict.problems.join('; ')).toBe(true);
            expect(proposalId).toBeUndefined();
            // The sweep found no candidate: no review ran, so there is no investigation and no
            // proposal anywhere in the space.
            expect(conversationId).toBeUndefined();
            const listed = await proposalsOfInvestigation(space);
            expect(listed).toHaveLength(0);
            // Nothing decided, so no alert of the rule carries an outcome tag.
            expect(await readAlertTags(esClient, space.spaceId)).toStrictEqual([]);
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
          // The review runs and ends failed on its diagnosis fallback: failed closed. `reached`
          // only holds what must complete.
          reached: [WORKER_ID, TUNING_SWEEP_WORKFLOW_ID, ABORT_STALE_WORKFLOW_ID],
          failedClosed: [TUNING_REVIEW_WORKFLOW_ID],
          skipped: [
            RULE_PREVIEW_WORKFLOW_ID,
            CREATE_PROPOSAL_WORKFLOW_ID,
            ...ACTIONS,
            JOURNAL_NOTE_WORKFLOW_ID,
          ],
          check: async ({ verdict, review, proposalId, conversationId, space }) => {
            expect(verdict.passed, verdict.problems.join('; ')).toBe(true);
            expect(proposalId).toBeUndefined();
            // The review opened its investigation, and the rejected answer raised no proposal on
            // it: listing the investigation's proposals finds none.
            expect(conversationId).toBeDefined();
            const listed = await proposalsOfInvestigation({
              ...space,
              conversationId: conversationId ?? '',
            });
            expect(listed).toHaveLength(0);
            // Nothing decided, so no alert of the rule carries an outcome tag.
            expect(await readAlertTags(esClient, space.spaceId)).toStrictEqual([]);
            // The review fails closed: the diagnosis step fails on the invalid answer, the review
            // posts why on its investigation and ends failed, and no proposal is raised.
            const diagnosis = review?.stepExecutions.find(
              ({ stepId }) => stepId === 'diagnose_rule'
            );
            expect(diagnosis?.status, 'the diagnosis step failed').toBe(ExecutionStatus.FAILED);
            expect(review?.status, 'the review ended failed').toBe(ExecutionStatus.FAILED);
          },
        });
      }
    );
  }
);
