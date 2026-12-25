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
import { ExecutionStatus, type WorkflowExecutionDto } from '@kbn/workflows';
import {
  assertJourney,
  decide,
  isChainSettled,
  poll,
  PUBLIC_API_HEADERS,
  readChain,
  runsOf,
  scriptedReview,
  withWorker,
  writeRunRecord,
  type ChainTrace,
  type SpaceArgs,
  type StructuredAnswerPicker,
} from '@kbn/alertzero-journey-harness';
import {
  ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID,
  ALERTZERO_FRONTIER_INFERENCE_FEATURE_ID,
  SYSTEM_SECURITY_WORKER_DETECTION_RULE_COVERAGE_ID,
} from '@kbn/alertzero-common';
import {
  apiTest,
  deleteSpaceAlertsIndex,
  enableAlertZeroInSpace,
  findStepOutputObject,
  getPlaywrightTagsFor,
  pinModelToProxy,
  runCleanupSteps,
  startReviewHarness,
} from '../../../scout_alertzero/api/fixtures';
import {
  AGENT_ANSWER_FIELD,
  coverageCleanUpSteps,
  createDisabledRule,
  createPrebuiltRuleAsset,
  deletePrebuiltRuleAsset,
  draftAnswer,
  draftedRule,
  enableContextEngineInSpace,
  listSpaceProposals,
  listSpaceRules,
  markGapProcessed,
  NO_COVERAGE_VERDICT,
  PREBUILT_RULE_VERSION,
  readExecution,
  readGapStatus,
  readSpaceProposals,
  seedCoverageGap,
  waitForSummaryRuns,
} from '../../../scout_alertzero/api/fixtures/journeys/j5';
import { createSystemIndicesEsClient } from '../../../scout/edr_response_actions/ui/fixtures/system_indices_es_client';

const WORKER_ID = SYSTEM_SECURITY_WORKER_DETECTION_RULE_COVERAGE_ID;
// Inlined: Playwright's esbuild cannot load the managed YAML behind @kbn/workflows/managed.
const SWEEP_WORKFLOW_ID = 'system-security-coverage-worker';
const REVIEW_WORKFLOW_ID = 'system-security-coverage-review';
const RULE_CREATION_WORKFLOW_ID = 'system-security-rule-creation';
const RULE_PREVIEW_WORKFLOW_ID = 'system-security-rule-preview';
const ABORT_STALE_WORKFLOW_ID = 'system-security-rule-abort-stale-proposals';
const CREATE_PROPOSAL_WORKFLOW_ID = 'system-create-alertzero-proposal';
const JOURNAL_NOTE_WORKFLOW_ID = 'system-alertzero-journal-note';
const CREATE_RULE_ACTION_ID = 'system-alertzero-action-create-rule';
const ENABLE_RULE_ACTION_ID = 'system-alertzero-action-enable-rule';
const INSTALL_RULE_ACTION_ID = 'system-alertzero-action-install-prebuilt-rule';

/** What every case runs: the worker, and the sweep with its abort of stale proposals. */
const SWEEP = [WORKER_ID, SWEEP_WORKFLOW_ID, ABORT_STALE_WORKFLOW_ID] as const;
/** What every case with a proposal runs. */
const TO_THE_GATE = [...SWEEP, REVIEW_WORKFLOW_ID, CREATE_PROPOSAL_WORKFLOW_ID] as const;
const ACTIONS = [CREATE_RULE_ACTION_ID, ENABLE_RULE_ACTION_ID, INSTALL_RULE_ACTION_ID] as const;
const DRAFTING = [RULE_CREATION_WORKFLOW_ID, RULE_PREVIEW_WORKFLOW_ID] as const;

/** What the scripted model of the harness writes as an investigation summary. */
const SCRIPTED_SUMMARY = 'The review made a proposal.';

const TEST_TIMEOUT_MS = 600_000;
/** From the worker's PATCH to the review parking on its gate, or ending without a proposal. */
const GATE_TIMEOUT_MS = 240_000;
/** From the decision to the last run of the chain ending. */
const SETTLE_TIMEOUT_MS = 180_000;
/** Where the run records go: `AZ_JOURNEY_RUN_RECORD_DIR`, or the tmp dir. */
const RUN_RECORD_DIR =
  process.env.AZ_JOURNEY_RUN_RECORD_DIR ?? path.join(os.tmpdir(), 'az-journey-j5');

/** The status text of every run of one workflow. */
const statusesOf = (trace: ChainTrace, workflowId: string): string =>
  runsOf(trace, workflowId)
    .map(({ status }) => status)
    .join(', ') || 'did not run';

/**
 * The J5 journey: the Rule Coverage worker starts, its sweep picks up a pending coverage gap, the
 * review asks a scripted model whether a rule covers it, raises the matching proposal, and the
 * analyst's decision settles it. Each case has its own space with at most one gap.
 */
apiTest.describe(
  'J5 coverage gap - rule journey',
  // Local only: the scripted model listens on the loopback of the test runner, which a Kibana on
  // Elastic Cloud cannot reach.
  { tag: [...getPlaywrightTagsFor('stateful', 'classic', 'local')] },
  () => {
    let adminHeaders: Record<string, string>;
    let llmProxy: LlmProxy | undefined;
    let stopHarness: (() => void) | undefined;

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
      space: SpaceArgs;
      /** The review's execution with its step outcomes, or undefined when no review ran. */
      review: WorkflowExecutionDto | undefined;
      /** Tool names of the forced calls the scripted model answered. */
      answeredToolCalls: string[];
    }

    interface Seeded {
      /** The id of the pending gap, or undefined when the case seeds none. */
      indicatorId?: string;
      pickStructuredAnswer: StructuredAnswerPicker;
    }

    interface CaseInput {
      fixtures: CaseFixtures;
      name: string;
      seed: (space: SpaceArgs) => Promise<Seeded>;
      /** The analyst's decision on the proposal. Absent: the case decides nothing. */
      decision?: 'approve' | 'dismiss';
      reached: readonly string[];
      skipped: readonly string[];
      failedClosed?: readonly string[];
      check: (result: CaseResult & { indicatorId: string | undefined }) => Promise<void>;
    }

    const runJourneyCase = async ({
      fixtures: { apiClient, apiServices, esClient, log },
      name,
      seed,
      decision,
      reached,
      skipped,
      failedClosed = [],
      check,
    }: CaseInput): Promise<void> => {
      const spaceId = `scout-journey-j5-${name}-${Date.now()}`;
      const space: SpaceArgs = { apiClient, headers: adminHeaders, spaceId };
      const milestones: Record<string, string> = {};
      const milestone = (id: string): void => {
        milestones[id] = new Date().toISOString();
      };
      const proxy = startedProxy();
      const journey = scriptedReview({ proxy, log });
      let stopModel: (() => void) | undefined;

      try {
        await apiServices.spaces.create({ id: spaceId, name: spaceId });
        await enableAlertZeroInSpace(space);
        await enableContextEngineInSpace(space);
        // The coverage check runs on the efficient feature and the draft on the frontier one.
        await pinModelToProxy({
          ...space,
          proxyPort: proxy.getPort(),
          featureIds: [
            ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID,
            ALERTZERO_FRONTIER_INFERENCE_FEATURE_ID,
          ],
        });
        const { indicatorId, pickStructuredAnswer } = await seed(space);
        stopModel = journey.start(pickStructuredAnswer);
        milestone('seeded');

        const outcome = await withWorker(
          {
            ...space,
            workerId: WORKER_ID,
            autonomy: 'assisted',
            log: (message) => log.info(message),
          },
          async (worker) => {
            milestone('worker_started');

            // A worker's own workflow is per space; the journey records it under the worker id.
            const readJourney = async (): Promise<ChainTrace | undefined> => {
              const chain = await readChain({ ...space, rootExecutionId: worker.executionId });
              if (!chain) {
                return undefined;
              }
              return {
                ...chain,
                nodes: chain.nodes.map((node) =>
                  node.executionId === worker.executionId
                    ? { ...node, workflowId: WORKER_ID }
                    : node
                ),
              };
            };
            const readSettled = async (): Promise<ChainTrace | undefined> => {
              const current = await readJourney();
              return current && isChainSettled(current) ? current : undefined;
            };

            if (decision) {
              const pending = await poll(
                `the proposal of the review`,
                async () => {
                  const proposals = await readSpaceProposals(space);
                  if (!proposals) {
                    return undefined;
                  }
                  const found = proposals.filter(({ status }) => status === 'pending');
                  if (found.length > 0) {
                    return found;
                  }
                  // A chain that ended without a proposal will never raise one.
                  const settled = await readSettled();
                  if (settled && runsOf(settled, REVIEW_WORKFLOW_ID).length > 0) {
                    throw new Error(
                      `The review ended without a proposal: ${statusesOf(
                        settled,
                        REVIEW_WORKFLOW_ID
                      )}`
                    );
                  }
                  return undefined;
                },
                { timeoutMs: GATE_TIMEOUT_MS, onPoll: journey.onPoll }
              );
              expect(pending, 'the review raised one proposal').toHaveLength(1);
              milestone('review_parked');
              // Read before the decision: closing the Investigation overwrites the summary. A
              // summary run ends `completed` when its model call failed, so the text is read.
              await poll(
                'the model-written summary on the Investigation',
                async () => {
                  const { body } = await apiClient.get<{ metadata?: { summary?: string } }>(
                    `/s/${spaceId}/api/agent_builder/conversations/${pending[0].conversationId}`,
                    { headers: { ...adminHeaders, ...PUBLIC_API_HEADERS }, responseType: 'json' }
                  );
                  return body.metadata?.summary === SCRIPTED_SUMMARY ? true : undefined;
                },
                { timeoutMs: GATE_TIMEOUT_MS, onPoll: journey.onPoll }
              );
              await decide({ ...space, proposalId: pending[0].id, action: decision });
              milestone('decided');
            }

            const trace = await poll(`the journey's chain to settle`, readSettled, {
              timeoutMs: decision ? SETTLE_TIMEOUT_MS : GATE_TIMEOUT_MS,
              onPoll: journey.onPoll,
            });
            // A review opens an investigation, whose notes start summary runs.
            if (!skipped.includes(REVIEW_WORKFLOW_ID)) {
              await waitForSummaryRuns({ ...space, onPoll: journey.onPoll });
            }
            milestone('chain_settled');

            const verdict = assertJourney(trace, { reached, skipped, failedClosed });
            const statuses = Object.fromEntries(
              [...new Set(trace.nodes.map(({ workflowId }) => workflowId))].map((id) => [
                id,
                statusesOf(trace, id),
              ])
            );
            await writeRunRecord(trace, verdict, {
              dir: RUN_RECORD_DIR,
              journey: 'j5_coverage',
              scenarioId: name,
              incidentId: spaceId,
              gitSha: process.env.BUILDKITE_COMMIT ?? 'local',
              modelPins: { model: 'scripted' },
              milestones,
              quality: { statuses },
            });
            log.info(
              `J5 ${name} executions: ${JSON.stringify(
                trace.nodes.map(({ workflowId, executionId, status }) => [
                  workflowId,
                  executionId,
                  status,
                ])
              )}`
            );
            return { trace, verdict };
          }
        );

        journey.verifyModelCalls();
        const { trace, verdict } = outcome;
        expect(verdict.passed, verdict.problems.join('; ')).toBe(true);
        const [reviewRun] = runsOf(trace, REVIEW_WORKFLOW_ID);
        if (decision === 'approve') {
          // An action run carries no proposal id: the proposal names the run.
          const [action] = trace.nodes.filter(({ workflowId }) =>
            (ACTIONS as readonly string[]).includes(workflowId)
          );
          expect(await listSpaceProposals(space)).toStrictEqual([
            expect.objectContaining({
              decision: 'approved',
              status: 'succeeded',
              actionExecutionId: action?.executionId,
            }),
          ]);
        }
        await check({
          answeredToolCalls: journey.model().answeredToolCalls,
          trace,
          space,
          indicatorId,
          review: reviewRun
            ? await readExecution({ ...space, executionId: reviewRun.executionId })
            : undefined,
        });
      } finally {
        stopModel?.();
        await runCleanupSteps([
          ...coverageCleanUpSteps({ ...space, esClient, gapName: spaceId }),
          { name: 'the space alerts index', run: () => deleteSpaceAlertsIndex(esClient, spaceId) },
          { name: `the space ${spaceId}`, run: () => apiServices.spaces.delete(spaceId) },
        ]);
      }
    };

    /** Seeds the gap, and scripts the coverage check's verdict and the rule draft. */
    const seedGap = async (
      esClient: EsClient,
      { spaceId }: SpaceArgs,
      verdict: Record<string, unknown>
    ) => {
      const { indicatorId, eventsIndex } = await seedCoverageGap({
        esClient,
        spaceId,
        name: spaceId,
      });
      const drafted = draftedRule({ name: spaceId, eventsIndex });
      const pickStructuredAnswer: StructuredAnswerPicker = (schemaProperties) => {
        if (schemaProperties.includes(AGENT_ANSWER_FIELD.verdict)) {
          return verdict;
        }
        return schemaProperties.includes(AGENT_ANSWER_FIELD.draft)
          ? draftAnswer(drafted)
          : undefined;
      };
      return { indicatorId, drafted, pickStructuredAnswer };
    };

    apiTest(
      'no pending gap starts no review and no proposal',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        await runJourneyCase({
          fixtures: { apiClient, apiServices, esClient, log },
          name: 'benign',
          // The same gap as the other cases, but already processed.
          seed: async (space) => {
            const { indicatorId, pickStructuredAnswer } = await seedGap(
              esClient,
              space,
              NO_COVERAGE_VERDICT
            );
            await markGapProcessed(esClient, indicatorId);
            return { indicatorId, pickStructuredAnswer };
          },
          reached: SWEEP,
          skipped: [REVIEW_WORKFLOW_ID, CREATE_PROPOSAL_WORKFLOW_ID, ...DRAFTING, ...ACTIONS],
          check: async ({ trace, space, indicatorId = '' }) => {
            expect(await readGapStatus(esClient, indicatorId)).toBe('processed');
            const [sweepRun] = runsOf(trace, SWEEP_WORKFLOW_ID);
            const sweep = await readExecution({ ...space, executionId: sweepRun.executionId });
            expect(findStepOutputObject(sweep, 'emit_result')).toMatchObject({
              pending: 0,
              started: 0,
            });
            expect(await listSpaceProposals(space)).toHaveLength(0);
          },
        });
      }
    );

    apiTest(
      'approving the drafted rule previews it, creates it and enables it',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        let expected: ReturnType<typeof draftedRule> | undefined;
        await runJourneyCase({
          fixtures: { apiClient, apiServices, esClient, log },
          name: 'create-approve',
          seed: async (space) => {
            const { drafted, ...seeded } = await seedGap(esClient, space, NO_COVERAGE_VERDICT);
            expected = drafted;
            return seeded;
          },
          decision: 'approve',
          reached: [...TO_THE_GATE, ...DRAFTING, CREATE_RULE_ACTION_ID],
          skipped: [ENABLE_RULE_ACTION_ID, INSTALL_RULE_ACTION_ID, JOURNAL_NOTE_WORKFLOW_ID],
          check: async ({ space, indicatorId = '' }) => {
            expect(await listSpaceRules(space)).toStrictEqual([
              expect.objectContaining({
                name: expected?.name,
                query: expected?.query,
                enabled: true,
              }),
            ]);
            expect(await readGapStatus(esClient, indicatorId)).toBe('processed');
          },
        });
      }
    );

    apiTest(
      'dismissing the drafted rule runs no action and creates no rule',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        await runJourneyCase({
          fixtures: { apiClient, apiServices, esClient, log },
          name: 'create-dismiss',
          seed: (space) => seedGap(esClient, space, NO_COVERAGE_VERDICT),
          decision: 'dismiss',
          reached: [...TO_THE_GATE, ...DRAFTING],
          skipped: [...ACTIONS, JOURNAL_NOTE_WORKFLOW_ID],
          check: async ({ space, indicatorId = '' }) => {
            expect(await listSpaceRules(space)).toHaveLength(0);
            expect(await listSpaceProposals(space)).toStrictEqual([
              expect.objectContaining({ decision: 'dismissed', status: 'no_action' }),
            ]);
            expect(await readGapStatus(esClient, indicatorId)).toBe('processed');
          },
        });
      }
    );

    apiTest(
      'approving the enable proposal turns on the disabled rule',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        await runJourneyCase({
          fixtures: { apiClient, apiServices, esClient, log },
          name: 'enable-approve',
          seed: async (space) => {
            const ruleId = `${space.spaceId}-disabled`;
            await createDisabledRule({ ...space, ruleId });
            return seedGap(esClient, space, {
              ...NO_COVERAGE_VERDICT,
              verdict: 'covered_disabled',
              rule_id: ruleId,
              rule_name: `${ruleId} rule`,
            });
          },
          decision: 'approve',
          reached: [...TO_THE_GATE, ENABLE_RULE_ACTION_ID],
          skipped: [
            ...DRAFTING,
            CREATE_RULE_ACTION_ID,
            INSTALL_RULE_ACTION_ID,
            JOURNAL_NOTE_WORKFLOW_ID,
          ],
          check: async ({ space, indicatorId = '' }) => {
            expect(await listSpaceRules(space)).toStrictEqual([
              expect.objectContaining({ rule_id: `${space.spaceId}-disabled`, enabled: true }),
            ]);
            expect(await readGapStatus(esClient, indicatorId)).toBe('processed');
          },
        });
      }
    );

    apiTest(
      'approving the install proposal installs and enables the prebuilt rule',
      async ({ apiClient, apiServices, config, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const ruleId = `scout-journey-j5-prebuilt-${Date.now()}`;
        // The asset lives in a restricted index that the `elastic` superuser cannot write.
        const systemEsClient = await createSystemIndicesEsClient(esClient, config);
        try {
          await runJourneyCase({
            fixtures: { apiClient, apiServices, esClient, log },
            name: 'install-approve',
            seed: async (space) => {
              await createPrebuiltRuleAsset(systemEsClient, ruleId);
              return seedGap(esClient, space, {
                ...NO_COVERAGE_VERDICT,
                verdict: 'prebuilt_available',
                rule_id: ruleId,
                rule_name: `${ruleId} rule`,
                prebuilt_version: PREBUILT_RULE_VERSION,
              });
            },
            decision: 'approve',
            reached: [...TO_THE_GATE, INSTALL_RULE_ACTION_ID],
            skipped: [
              ...DRAFTING,
              CREATE_RULE_ACTION_ID,
              ENABLE_RULE_ACTION_ID,
              JOURNAL_NOTE_WORKFLOW_ID,
            ],
            check: async ({ space, indicatorId = '' }) => {
              expect(await listSpaceRules(space)).toStrictEqual([
                expect.objectContaining({ rule_id: ruleId, enabled: true }),
              ]);
              expect(await readGapStatus(esClient, indicatorId)).toBe('processed');
            },
          });
        } finally {
          await deletePrebuiltRuleAsset(systemEsClient, ruleId);
          await systemEsClient.close();
        }
      }
    );

    apiTest(
      'an invalid model answer raises no proposal and the review fails closed',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        await runJourneyCase({
          fixtures: { apiClient, apiServices, esClient, log },
          name: 'invalid-output',
          // A verdict outside the schema.
          seed: (space) =>
            seedGap(esClient, space, { ...NO_COVERAGE_VERDICT, verdict: 'maybe_covered' }),
          reached: [...SWEEP, JOURNAL_NOTE_WORKFLOW_ID],
          failedClosed: [REVIEW_WORKFLOW_ID],
          skipped: [CREATE_PROPOSAL_WORKFLOW_ID, ...DRAFTING, ...ACTIONS],
          check: async ({ answeredToolCalls, review, space, indicatorId = '' }) => {
            expect(answeredToolCalls, 'the invalid verdict was delivered').toContain(
              'structured_answer'
            );
            expect(review?.status, 'the review ended failed').toBe(ExecutionStatus.FAILED);
            const check = review?.stepExecutions.find(({ stepId }) => stepId === 'coverage_check');
            expect(check?.status, 'the coverage check failed').toBe(ExecutionStatus.FAILED);
            expect(check?.error?.message, 'why the coverage check failed').toContain(
              'Tool call arguments for structured_answer'
            );
            expect(review?.error?.message, 'why the review failed').toContain(
              'coverage_check produced no verdict'
            );
            expect(await listSpaceProposals(space)).toHaveLength(0);
            expect(await listSpaceRules(space)).toHaveLength(0);
            expect(await readGapStatus(esClient, indicatorId)).toBe('pending');
          },
        });
      }
    );
  }
);
