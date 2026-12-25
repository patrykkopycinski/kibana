/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import os from 'os';
import path from 'path';
import type { ApiClientFixture, ApiServicesFixture, EsClient } from '@kbn/scout-security';
import type { ToolingLog } from '@kbn/tooling-log';
import { expect } from '@kbn/scout-security/api';
import { createLlmProxy, type LlmProxy } from '@kbn/ftr-llm-proxy';
import { isTerminalStatus, type ExecutionStatus, type WorkflowExecutionDto } from '@kbn/workflows';
import {
  assertJourney,
  decide,
  descendantsOfRoot,
  descendsFromRoot,
  expectStatus,
  followChain,
  incidentTag,
  isChainSettled,
  proposalsFor,
  PUBLIC_API_HEADERS,
  readChain,
  runsOf,
  seedIncident,
  startScriptedModel,
  withWorker,
  writeCompleteRunRecord,
  type ChainNode,
  type ChainTrace,
  type SpaceArgs,
  type StructuredAnswerPicker,
} from '@kbn/alertzero-journey-harness';
import {
  apiTest,
  deleteSpaceAlertsIndex,
  enableAlertZeroInSpace,
  getPlaywrightTagsFor,
  runCleanupSteps,
  spaceUrl,
  withHuntHeaders,
} from '../../../scout_alertzero/api/fixtures';
import {
  ANALYSIS_WORKFLOW_ID,
  ATTACH_WORKFLOW_ID,
  FP_CHAIN_TAG,
  FORENSICS_AI_INDEX_ID,
  GENERATION_WORKFLOW_ID,
  HANDOFF_ACTION_WORKFLOW_ID,
  JOURNAL_NOTE_WORKFLOW_ID,
  PROPOSAL_GATE_WORKFLOW_ID,
  REVIEW_WORKFLOW_ID,
  RUNNER_WORKFLOW_ID,
  SUMMARY_WORKFLOW_ID,
  WORKER_ID,
  describeFailedRuns,
  listProposals,
  pinModelToProxy,
  prepareGeneration,
  readAttackStatuses,
  readExecutionWithOutput,
  readIncidentAlerts,
  readInvestigation,
  readPendingIndicators,
  readRunInputs,
  readStepOutput,
  seededAlerts,
  singleRun,
  waitFor,
  waitForInvestigationId,
} from '../../../scout_alertzero/api/fixtures/journeys/j2a';
import {
  pickAnalysisAnswer,
  pickGenerationReply,
  pickInvalidAnalysisAnswer,
  GENERATION_INSIGHTS,
} from '../../../scout_alertzero/api/fixtures/journeys/j2a/scripted_replies';

/** Set per case: every journal note is a child run, so one review takes several minutes. */
const TEST_TIMEOUT_MS = 1_200_000;
/**
 * Per chain wait. The analysis retries a failed run twice, 30 s and 60 s later, so the chain of
 * the invalid case needs more than 90 s on top of the runs themselves to settle.
 */
const CHAIN_TIMEOUT_MS = 420_000;
/** The review journals each step before its gate; a loaded host takes that past 7 minutes. */
const PROPOSAL_TIMEOUT_MS = 600_000;
const STEP_READ_TIMEOUT_MS = 60_000;
/** Every journal note cancels the summary run in progress, which then settles for 10 s again. */
const SUMMARY_WAIT_TIMEOUT_MS = 120_000;
/** The scripted `investigation_summary` reply of the journey harness. */
const WRITTEN_SUMMARY = 'The review made a proposal.';

interface JourneySpace extends SpaceArgs {
  esClient: EsClient;
  log: ToolingLog;
}

/** The fixtures a journey case uses, as `apiTest` hands them out. */
interface JourneyFixtures {
  apiClient: ApiClientFixture;
  apiServices: ApiServicesFixture;
  esClient: EsClient;
  log: ToolingLog;
}

interface JourneyOutcome {
  space: JourneySpace;
  incidentId: string;
  /** The chain of the floor worker's first execution, once every run in it ended. */
  trace: ChainTrace;
  review: ChainNode;
  investigationId: string;
  /** The handoff action run, when one ran. */
  handoffAction?: ChainNode;
  milestones: Record<string, string>;
}

/**
 * A `followChain` predicate that logs every change of the chain's run statuses, so a wait that
 * times out shows in the log which run never ended.
 */
const logChain = (log: ToolingLog, done: (trace: ChainTrace) => boolean) => {
  let last = '';
  return (trace: ChainTrace): boolean => {
    const state = trace.nodes
      .map(({ workflowId, status, executionId }) => `${workflowId}=${status} (${executionId})`)
      .join(', ');
    if (state !== last) {
      last = state;
      log.info(`[chain] ${state}`);
    }
    return done(trace);
  };
};

/**
 * `followChain`, restarted when the harness's step walk reads a run that is still being written:
 * the steps route then counts more steps than its pages hold.
 */
const followSettlingChain = async (
  args: Parameters<typeof followChain>[0]
): ReturnType<typeof followChain> => {
  const deadline = Date.now() + CHAIN_TIMEOUT_MS;
  for (;;) {
    try {
      return await followChain(args);
    } catch (error) {
      if (!String(error).includes('holds no step with') || Date.now() > deadline) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
};

/**
 * Seeds an incident, starts the floor worker on the scripted model, and follows its chain. While
 * the review is parked on the handoff gate, decides the proposal as asked; then waits for the
 * chain to settle.
 */
const runJourney = async (
  proxy: LlmProxy,
  space: JourneySpace,
  analysis: StructuredAnswerPicker,
  decision: 'approve' | 'dismiss' | undefined,
  /** Checks that need the model still answering: runs outside the chain may still call it. */
  verify: (outcome: JourneyOutcome) => Promise<void>,
  /** Workflows the case expects to end failed: any other failed run fails the case at once. */
  expectedFailed: readonly string[] = []
): Promise<JourneyOutcome> => {
  // The review must not close its Investigation before the parallel attach has read it: attach
  // starts a second review for a closed one, and the scripted analysis answers instantly.
  let releaseAnalysis = () => {};
  const attachFinished = new Promise<void>((resolve) => (releaseAnalysis = resolve));
  const model = startScriptedModel({
    proxy,
    log: space.log,
    pickStructuredAnswer: analysis,
    pickTextReply: pickGenerationReply,
    holdReply: ({ tool_choice: choice }) =>
      typeof choice === 'object' && choice?.function.name === 'structured_answer'
        ? attachFinished
        : undefined,
  });
  try {
    const incident = await seedIncident({ ...space, alerts: seededAlerts() });
    const outcome = await withWorker(
      {
        ...space,
        workerId: WORKER_ID,
        log: (message) => space.log.info(message),
      },
      async (worker) => {
        const milestones: Record<string, string> = {};
        // The first wait ends once the review has started, or the chain settled without one: a
        // failed worker or generation would otherwise burn the whole wait.
        await followSettlingChain({
          ...space,
          rootExecutionId: worker.executionId,
          timeoutMs: CHAIN_TIMEOUT_MS,
          until: logChain(
            space.log,
            (current) => runsOf(current, REVIEW_WORKFLOW_ID).length > 0 || isChainSettled(current)
          ),
        });
        const started = await readChain({ ...space, rootExecutionId: worker.executionId });
        if (!started) {
          throw new Error('The chain of the first execution was not readable');
        }
        const reviews = runsOf(started, REVIEW_WORKFLOW_ID);
        if (reviews.length === 0) {
          throw new Error(
            `No ${REVIEW_WORKFLOW_ID} run in the chain:\n${await describeFailedRuns(space, started)}`
          );
        }
        const reviewId = reviews[0].executionId;
        const investigationId = await waitForInvestigationId(space, reviewId, STEP_READ_TIMEOUT_MS);
        milestones.investigation_opened = new Date().toISOString();
        await followSettlingChain({
          ...space,
          rootExecutionId: worker.executionId,
          timeoutMs: CHAIN_TIMEOUT_MS,
          until: logChain(space.log, (current) => {
            const attaches = runsOf(current, ATTACH_WORKFLOW_ID);
            return (
              attaches.length > 0 &&
              attaches.every(({ status }) => status === 'completed' || status === 'failed')
            );
          }),
        });
        releaseAnalysis();

        if (decision) {
          const proposals = await waitFor(
            `a proposal on Investigation ${investigationId}`,
            async () => {
              try {
                const listed = await listProposals(space, investigationId);
                return listed.length > 0 ? listed : undefined;
              } catch (error) {
                // The first proposal creates its index, whose shard may not be searchable yet.
                if (String(error).includes('no_shard_available_action_exception')) {
                  return undefined;
                }
                throw error;
              }
            },
            { timeoutMs: PROPOSAL_TIMEOUT_MS }
          );
          expect(proposals).toHaveLength(1);
          await decide({ ...space, proposalId: proposals[0].id, action: decision });
          milestones.decided = new Date().toISOString();
        }

        const trace = await followSettlingChain({
          ...space,
          rootExecutionId: worker.executionId,
          timeoutMs: CHAIN_TIMEOUT_MS,
          until: logChain(space.log, isChainSettled),
        });
        const failed = trace.nodes.filter(
          ({ workflowId, status }) => status === 'failed' && !expectedFailed.includes(workflowId)
        );
        if (failed.length > 0) {
          throw new Error(
            `The chain ended with failed runs: ${failed
              .map(({ workflowId }) => workflowId)
              .join(', ')}\n${await describeFailedRuns(space, trace)}`
          );
        }
        milestones.chain_settled = new Date().toISOString();
        return {
          space,
          incidentId: incident.incidentId,
          trace,
          review: singleRun(trace, REVIEW_WORKFLOW_ID),
          investigationId,
          handoffAction: runsOf(trace, HANDOFF_ACTION_WORKFLOW_ID)[0],
          milestones,
        };
      }
    );
    await verify(outcome);
    // `stop` clears the proxy's requests, so the model calls are checked while it runs.
    expect(model.unansweredToolCalls).toStrictEqual([]);
    expect(model.unmatchedRequestCount()).toBe(0);
    return outcome;
  } finally {
    releaseAnalysis();
    model.stop();
  }
};

/** What every journey case holds of the chain: root isolation, the review's children, no open run. */
const expectCommonChain = (outcome: JourneyOutcome, expected: { handoff: boolean }) => {
  const { trace, review } = outcome;
  expect(descendantsOfRoot(trace)).toStrictEqual(trace.nodes);
  // A fresh run groups the two same-run insights: one review, one attach, both from the runner.
  expect(
    trace.nodes.some(
      ({ workflowId, parentExecutionId }) =>
        workflowId === ATTACH_WORKFLOW_ID &&
        parentExecutionId === singleRun(trace, RUNNER_WORKFLOW_ID).executionId
    ),
    `${ATTACH_WORKFLOW_ID} is a child of the runner`
  ).toBe(true);
  // The floor worker's execution is the root; its workflow id is the worker id suffixed with the
  // space, so it is read from the root node rather than spelled out.
  const floor = trace.nodes.find(({ executionId }) => executionId === trace.rootExecutionId);
  expect(floor, 'the root of the chain was read').toBeDefined();
  const verdict = assertJourney(trace, {
    reached: [
      ...(expected.handoff ? [PROPOSAL_GATE_WORKFLOW_ID, HANDOFF_ACTION_WORKFLOW_ID] : []),
      String(floor?.workflowId),
      RUNNER_WORKFLOW_ID,
      GENERATION_WORKFLOW_ID,
      ATTACH_WORKFLOW_ID,
      REVIEW_WORKFLOW_ID,
    ],
    skipped: expected.handoff ? [] : [HANDOFF_ACTION_WORKFLOW_ID],
  });
  expect(verdict.problems).toStrictEqual([]);
  // The review started its analysis and its journal notes itself.
  for (const workflowId of [ANALYSIS_WORKFLOW_ID, JOURNAL_NOTE_WORKFLOW_ID]) {
    expect(
      trace.nodes.some(
        ({ workflowId: id, parentExecutionId }) =>
          id === workflowId && parentExecutionId === review.executionId
      ),
      `${workflowId} is a child of the review`
    ).toBe(true);
  }
  return verdict;
};

apiTest.describe(
  'Journey J2a - Attack Discovery to review, handoff or close',
  // Local only: the scripted model listens on the loopback of the test runner, which a Kibana on
  // Elastic Cloud cannot reach.
  { tag: [...getPlaywrightTagsFor('stateful', 'classic', 'local')] },
  () => {
    let adminHeaders: Record<string, string>;
    let llmProxy: LlmProxy | undefined;

    const startedProxy = (): LlmProxy => {
      if (!llmProxy) {
        throw new Error('The LLM proxy did not start');
      }
      return llmProxy;
    };

    apiTest.beforeAll(async ({ samlAuth, log }) => {
      const { cookieHeader } = await samlAuth.asInteractiveUser('admin');
      adminHeaders = withHuntHeaders(cookieHeader);
      llmProxy = await createLlmProxy(log);
    });

    apiTest.afterAll(() => {
      llmProxy?.close();
    });

    /** A fresh space with AlertZero enabled and its model features on the proxy. */
    const setupSpace = async (
      fixtures: JourneyFixtures,
      scenarioId: string
    ): Promise<JourneySpace> => {
      const spaceId = `scout-j2a-${scenarioId}-${Date.now()}`;
      await fixtures.apiServices.spaces.create({ id: spaceId, name: spaceId });
      const space: JourneySpace = {
        apiClient: fixtures.apiClient,
        headers: adminHeaders,
        spaceId,
        esClient: fixtures.esClient,
        log: fixtures.log,
      };
      await enableAlertZeroInSpace(space);
      await prepareGeneration(space);
      await pinModelToProxy({ ...space, proxyPort: startedProxy().getPort() });
      return space;
    };

    const teardown = async (esClient: EsClient, space: JourneySpace) =>
      runCleanupSteps([
        { name: 'alerts index', run: () => deleteSpaceAlertsIndex(esClient, space.spaceId) },
        { name: 'space', run: () => space.apiClient.delete(`api/spaces/space/${space.spaceId}`) },
      ]);

    /** The handoff's contract and result: what J2b seeds from, field by field. */
    const expectHandoffState = async (outcome: JourneyOutcome) => {
      const { space, review, investigationId, handoffAction } = outcome;
      const actionId = handoffAction?.executionId;
      expect(actionId, 'the handoff action ran').toBeDefined();
      expect(handoffAction?.status).toBe('completed');

      const reviewExecution = await readExecutionWithOutput(space, review.executionId);
      if (!reviewExecution) {
        throw new Error(`Review ${review.executionId} was not readable`);
      }
      const gate = readStepOutput(reviewExecution, 'escalation_gate');
      expect(gate).toMatchObject({ status: 'succeeded', decision: 'approved' });
      const proposalId = gate?.proposalId;
      expect(typeof proposalId).toBe('string');

      // The action's inputs hold no proposal id: the run is tied to the proposal through the
      // gate run that returned it.
      const gateRuns = await Promise.all(
        runsOf(outcome.trace, PROPOSAL_GATE_WORKFLOW_ID).map(async ({ executionId }) => {
          const run = await readExecutionWithOutput(space, executionId);
          const output =
            run &&
            (readStepOutput(run, 'create_proposal_as_caller') ??
              readStepOutput(run, 'create_proposal_as_worker'));
          return { executionId, proposalId: output?.proposalId };
        })
      );
      const gateRunId = gateRuns.find((run) => run.proposalId === proposalId)?.executionId;
      expect(gateRunId, 'a gate run returned the proposal').toBeDefined();
      expect(
        descendsFromRoot(
          { rootExecutionId: gateRunId ?? '', nodes: outcome.trace.nodes },
          handoffAction as ChainNode
        ),
        'the handoff action descends from the gate run of the proposal'
      ).toBe(true);

      const actionExecution = await readExecutionWithOutput(space, actionId ?? '');
      if (!actionExecution) {
        throw new Error(`Handoff action ${actionId} was not readable`);
      }
      expect(actionExecution.workflowId).toBe(HANDOFF_ACTION_WORKFLOW_ID);
      expect(actionExecution.status).toBe('completed');
      const actionInput = readRunInputs(actionExecution)?.actionInput as
        | Record<string, unknown>
        | undefined;
      expect(actionInput).toMatchObject({
        ai_index_id: FORENSICS_AI_INDEX_ID,
        investigation_id: investigationId,
        classification: 'true_positive',
        workflow_execution_id: review.executionId,
      });
      const attackDiscoveryId = actionInput?.attack_discovery_id;
      expect(typeof attackDiscoveryId).toBe('string');
      expect(readStepOutput(actionExecution, 'emit_result')).toMatchObject({
        kiId: `analyze-endpoint-${String(attackDiscoveryId)}`,
        aiIndexId: FORENSICS_AI_INDEX_ID,
      });

      // The knowledge indicator is what the Forensics sweep picks up, so J2b seeds from it.
      const kiId = `analyze-endpoint-${String(attackDiscoveryId)}`;
      const indicator = await waitFor(
        `the pending knowledge indicator ${kiId}`,
        async () => (await readPendingIndicators(space)).find(({ id }) => id === kiId)?.indicator,
        { timeoutMs: STEP_READ_TIMEOUT_MS }
      );
      expect(indicator.type).toBe('security.analyze_endpoint');
      expect(indicator.tags).toStrictEqual(['consumer:forensics', 'watch:floor']);
      expect(indicator.attributes).toMatchObject({
        status: 'pending',
        producer: 'alertzero.ad_review.handoff_to_forensics.v1',
        watch_id: 'floor',
        attack_discovery_alert_id: attackDiscoveryId,
        investigation_id: investigationId,
        space_id: space.spaceId,
        classification: 'true_positive',
        workflow_execution_id: review.executionId,
      });

      // The proposal the gate created records the approval that ran the action.
      expect(await listProposals(space, investigationId)).toStrictEqual([
        expect.objectContaining({ id: proposalId, status: 'succeeded' }),
      ]);
      // The Investigation stays open for the forensics report.
      const metadata = (await readInvestigation(space, investigationId)).metadata as
        | Record<string, unknown>
        | undefined;
      expect(metadata).toMatchObject({ status: 'open' });
      expect(String(metadata?.verdict)).toContain('Handed off to Forensics Watch');
    };

    /**
     * `investigation_summary` runs from `ai.conversation.updated` once the conversation has been
     * quiet for 10 s; it is not in the review's chain. Assert it reached, by listing its runs
     * started after the review opened the Investigation. A newer conversation event cancels the
     * run in progress, so the runs are read until all ended and one of them was not cancelled.
     * `summary` is the text the Investigation must hold afterwards.
     */
    const expectSummaryReached = async (outcome: JourneyOutcome, written?: string) => {
      let lastStatuses = '';
      const listed = await waitFor(
        `${SUMMARY_WORKFLOW_ID} to run after the review`,
        async () => {
          const response = await outcome.space.apiClient.get<{
            results?: Array<{ startedAt?: string; status: ExecutionStatus }>;
          }>(
            spaceUrl(
              `api/workflows/workflow/${SUMMARY_WORKFLOW_ID}/executions`,
              outcome.space.spaceId
            ),
            {
              headers: { ...outcome.space.headers, ...PUBLIC_API_HEADERS },
              responseType: 'json',
            }
          );
          if (response.statusCode === 404 || response.statusCode >= 500) {
            return undefined;
          }
          expectStatus(`List the runs of ${SUMMARY_WORKFLOW_ID}`, response);
          const since = Date.parse(outcome.milestones.investigation_opened ?? '');
          const runs = (response.body.results ?? []).filter(
            ({ startedAt }) => typeof startedAt === 'string' && Date.parse(startedAt) >= since
          );
          const statuses = runs.map(({ status }) => status).join(', ');
          if (statuses !== lastStatuses) {
            lastStatuses = statuses;
            outcome.space.log.info(`[summary] ${statuses}`);
          }
          const ended = runs.every(({ status }) => isTerminalStatus(status));
          return ended && runs.some(({ status }) => status !== 'cancelled') ? runs : undefined;
        },
        { timeoutMs: SUMMARY_WAIT_TIMEOUT_MS }
      );
      const notCancelled = listed.filter(({ status }) => status !== 'cancelled');
      expect(notCancelled.map(({ status }) => status)).toStrictEqual(
        notCancelled.map(() => 'completed')
      );
      // A run whose model call failed still ends `completed`, so the written summary is read.
      const { title, metadata } = await readInvestigation(outcome.space, outcome.investigationId);
      if (written !== undefined) {
        expect(metadata).toMatchObject({ summary: written });
        return;
      }
      // An Investigation without a proposal is not rewritten (the summary step skips it with
      // `no_proposal`), so it keeps the summary of the discovery under review, named by its title.
      const reviewed = GENERATION_INSIGHTS.insights.find((insight) => insight.title === title);
      expect(reviewed, `a scripted discovery is titled ${String(title)}`).toBeDefined();
      expect(metadata).toMatchObject({ summary: reviewed?.summaryMarkdown });
    };

    /** Writes the run record of a journey under the OS temp dir and returns its file. */
    const recordRun = async (
      outcome: JourneyOutcome,
      verdict: ReturnType<typeof assertJourney>,
      scenarioId: string
    ) => {
      const written = await writeCompleteRunRecord(outcome.space, outcome.trace, verdict, {
        dir: path.join(os.tmpdir(), 'az-journey-j2a'),
        journey: 'j2a_attack_discovery',
        scenarioId,
        incidentId: outcome.incidentId,
        gitSha: process.env.BUILDKITE_COMMIT ?? 'local',
        modelPins: { model: 'scripted' },
        milestones: outcome.milestones,
      });
      expect(written.completeness).toMatchObject({ missing: [], not_listed: [] });
      return written;
    };

    apiTest(
      'TP: the approved handoff proposal runs action_handoff_to_forensics',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const fixtures = { apiClient, apiServices, esClient, log };
        const space = await setupSpace(fixtures, 'tp');
        try {
          const outcome = await runJourney(
            startedProxy(),
            space,
            pickAnalysisAnswer('true_positive'),
            'approve',
            (current) => expectSummaryReached(current, WRITTEN_SUMMARY)
          );
          const verdict = expectCommonChain(outcome, { handoff: true });
          await expectHandoffState(outcome);
          const { file } = await recordRun(outcome, verdict, 'tp_handoff_approved');
          expect(file.endsWith('.json')).toBe(true);
        } finally {
          await teardown(esClient, space);
        }
      }
    );

    apiTest(
      'FP: a false_positive verdict closes the Investigation and the attack and retires the alerts',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const fixtures = { apiClient, apiServices, esClient, log };
        const space = await setupSpace(fixtures, 'fp');
        try {
          const outcome = await runJourney(
            startedProxy(),
            space,
            pickAnalysisAnswer('false_positive'),
            undefined,
            (current) => expectSummaryReached(current)
          );
          const verdict = expectCommonChain(outcome, { handoff: false });

          // No proposal: the review's FP branch closes on its own.
          expect(await listProposals(space, outcome.investigationId)).toStrictEqual([]);
          expect(await proposalsFor({ ...space, incidentId: outcome.incidentId })).toStrictEqual(
            []
          );
          const reviewExecution = await readExecutionWithOutput(space, outcome.review.executionId);
          const analysis = readStepOutput(
            reviewExecution as WorkflowExecutionDto,
            'run_fp_tp_analysis'
          );
          expect(analysis).toMatchObject({ verdict: 'false_positive' });

          // The Investigation and the attack are closed as a false positive.
          const metadata = (await readInvestigation(space, outcome.investigationId)).metadata as
            | Record<string, unknown>
            | undefined;
          expect(metadata).toMatchObject({ status: 'closed', close_reason: 'false_positive' });
          // The reviewed discovery and its attached sibling.
          expect(await readAttackStatuses({ esClient, spaceId: space.spaceId })).toStrictEqual([
            'closed',
            'closed',
          ]);

          // The alerts are retired under the FP-chain tag and acknowledged.
          const alerts = await waitFor(
            'the incident alerts to be tagged and acknowledged',
            async () => {
              const current = await readIncidentAlerts({
                esClient,
                spaceId: space.spaceId,
                tag: incidentTag(outcome.incidentId),
              });
              return current.length === 3 &&
                current.every(
                  ({ status, tags }) => status === 'acknowledged' && tags.includes(FP_CHAIN_TAG)
                )
                ? current
                : undefined;
            },
            { timeoutMs: STEP_READ_TIMEOUT_MS }
          );
          expect(alerts).toHaveLength(3);
          await recordRun(outcome, verdict, 'fp_closed');
        } finally {
          await teardown(esClient, space);
        }
      }
    );

    apiTest(
      'dismissed: a dismissed handoff proposal runs no action and closes the Investigation',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const fixtures = { apiClient, apiServices, esClient, log };
        const space = await setupSpace(fixtures, 'dismissed');
        try {
          const outcome = await runJourney(
            startedProxy(),
            space,
            pickAnalysisAnswer('true_positive'),
            'dismiss',
            (current) => expectSummaryReached(current, WRITTEN_SUMMARY)
          );
          const verdict = expectCommonChain(outcome, { handoff: false });
          expect(outcome.handoffAction).toBeUndefined();

          const reviewExecution = await readExecutionWithOutput(space, outcome.review.executionId);
          const gate = readStepOutput(reviewExecution as WorkflowExecutionDto, 'escalation_gate');
          expect(gate).toMatchObject({ status: 'no_action', decision: 'dismissed' });
          const metadata = (await readInvestigation(space, outcome.investigationId)).metadata as
            | Record<string, unknown>
            | undefined;
          expect(metadata).toMatchObject({ status: 'closed', close_reason: 'other' });
          await recordRun(outcome, verdict, 'handoff_dismissed');
        } finally {
          await teardown(esClient, space);
        }
      }
    );

    apiTest(
      'invalid: an unusable analysis payload fails the analysis and the review takes no lifecycle action',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const fixtures = { apiClient, apiServices, esClient, log };
        const space = await setupSpace(fixtures, 'invalid');
        try {
          const outcome = await runJourney(
            startedProxy(),
            space,
            pickInvalidAnalysisAnswer,
            undefined,
            (current) => expectSummaryReached(current),
            [ANALYSIS_WORKFLOW_ID]
          );
          // Fail closed: the analysis run failed, and nothing behind it ran.
          const verdict = assertJourney(outcome.trace, {
            reached: [
              RUNNER_WORKFLOW_ID,
              GENERATION_WORKFLOW_ID,
              ATTACH_WORKFLOW_ID,
              REVIEW_WORKFLOW_ID,
            ],
            skipped: [HANDOFF_ACTION_WORKFLOW_ID, PROPOSAL_GATE_WORKFLOW_ID],
            failedClosed: [ANALYSIS_WORKFLOW_ID],
          });
          expect(verdict.problems).toStrictEqual([]);
          // It failed at the verdict contract, not on an unrelated error. The `workflow.fail`
          // message does not survive the workflow's declared outputs, so the steps are read.
          const analysis = (await readExecutionWithOutput(
            space,
            singleRun(outcome.trace, ANALYSIS_WORKFLOW_ID).executionId
          )) as WorkflowExecutionDto;
          // The step only fires on an invalid payload. The engine records it under its `if`
          // wrapper's prefix, so the failed step is matched by suffix.
          const failedSteps = analysis.stepExecutions
            .filter(({ status }) => status === 'failed')
            .map(({ stepId }) => stepId);
          expect(
            failedSteps.some((stepId) => stepId.endsWith('require_supported_verdict')),
            `failed steps: ${failedSteps.join(', ')}`
          ).toBe(true);

          expect(await listProposals(space, outcome.investigationId)).toStrictEqual([]);
          const metadata = (await readInvestigation(space, outcome.investigationId)).metadata as
            | Record<string, unknown>
            | undefined;
          // Left open for manual review; no classification, no closure.
          expect(metadata).toMatchObject({ status: 'open' });
          expect(String(metadata?.verdict)).toContain('NO CLASSIFICATION');
          expect(await readAttackStatuses({ esClient, spaceId: space.spaceId })).toStrictEqual([
            'open',
            'open',
          ]);
          const alerts = await readIncidentAlerts({
            esClient,
            spaceId: space.spaceId,
            tag: incidentTag(outcome.incidentId),
          });
          expect(
            alerts.map(({ status, tags }) => ({ status, fpChain: tags.includes(FP_CHAIN_TAG) }))
          ).toStrictEqual(Array(3).fill({ status: 'open', fpChain: false }));
          await recordRun(outcome, verdict, 'invalid_analysis');
        } finally {
          await teardown(esClient, space);
        }
      }
    );
  }
);
