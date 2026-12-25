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
import {
  assertJourney,
  decide,
  followChain,
  readChain,
  runsOf,
  startScriptedModel,
  withWorker,
  writeCompleteRunRecord,
  type ChainNode,
  type ChainTrace,
  type JourneyVerdict,
  type SpaceArgs,
  type StructuredAnswerPicker,
} from '@kbn/alertzero-journey-harness';
import {
  apiTest,
  deleteSpaceAlertsIndex,
  enableAlertZeroInSpace,
  getPlaywrightTagsFor,
  runCleanupSteps,
  withHuntHeaders,
} from '../../../scout_alertzero/api/fixtures';
import {
  WORKER_ID,
  listProposals,
  pinModelToProxy,
  prepareSpace,
  readExecutionWithOutput,
  readInvestigation,
  readRunInputs,
  readStepRequestBody,
  seedHandoff,
  waitFor,
  waitForSemanticInference,
  waitForSummaryRuns,
  type ListedProposal,
  type SeededHandoff,
} from '../../../scout_alertzero/api/fixtures/journeys/j2b';
import {
  ACTIONS_LIST_TOOL_NAME,
  CLOSE_ACTION_WORKFLOW_ID,
  CLOSE_ATTACK_WORKFLOW_ID,
  CLOSE_GATE_WORKFLOW_ID,
  CREATE_PROPOSAL_WORKFLOW_ID,
  DEFEND_ACTIONS,
  FORENSICS_AI_INDEX_ID,
  JOURNAL_NOTE_WORKFLOW_ID,
  PROPOSAL_GATE_WORKFLOW_ID,
  RUN_ANALYSIS_WORKFLOW_ID,
  type DefendAction,
} from '../../../scout_alertzero/api/fixtures/journeys/j2b/constants';
import {
  pickAnalysisAnswer,
  pickCatalogToolCall,
  type AnalysisOutcome,
} from '../../../scout_alertzero/api/fixtures/journeys/j2b/scripted_replies';

const TEST_TIMEOUT_MS = 600_000;
const STEP_READ_TIMEOUT_MS = 180_000;
const CHAIN_TIMEOUT_MS = 240_000;
const INFERENCE_READY_TIMEOUT_MS = 600_000;
const DEFEND_ENDPOINT_PATH = '/api/endpoint/action/';

interface JourneySpace extends SpaceArgs {
  esClient: EsClient;
  log: ToolingLog;
}

interface JourneyFixtures {
  apiClient: ApiClientFixture;
  apiServices: ApiServicesFixture;
  esClient: EsClient;
  log: ToolingLog;
}

/** A proposal that no longer waits for an answer or an execution. */
const isDecided = ({ status }: ListedProposal): boolean =>
  status !== undefined && status !== 'pending' && status !== 'executing';

/** Proposals on the Investigation that are not yet decided, oldest first. */
const pendingOf = (proposals: readonly ListedProposal[]): ListedProposal[] =>
  proposals.filter(({ status }) => status === 'pending');

const closeGateRuns = (trace: ChainTrace): ChainNode[] => runsOf(trace, CLOSE_GATE_WORKFLOW_ID);

apiTest.describe(
  'Journey J2b - Forensics to containment',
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

    apiTest.beforeAll(async ({ samlAuth, esClient, log }) => {
      apiTest.setTimeout(INFERENCE_READY_TIMEOUT_MS + 60_000);
      await waitForSemanticInference(esClient, { timeoutMs: INFERENCE_READY_TIMEOUT_MS });
      const { cookieHeader } = await samlAuth.asInteractiveUser('admin');
      adminHeaders = withHuntHeaders(cookieHeader);
      llmProxy = await createLlmProxy(log);
    });

    apiTest.afterAll(() => {
      llmProxy?.close();
    });

    const setupSpace = async (
      fixtures: JourneyFixtures,
      scenarioId: string
    ): Promise<JourneySpace> => {
      const spaceId = `scout-j2b-${scenarioId}-${Date.now()}`;
      await fixtures.apiServices.spaces.create({ id: spaceId, name: spaceId });
      const space: JourneySpace = {
        apiClient: fixtures.apiClient,
        headers: adminHeaders,
        spaceId,
        esClient: fixtures.esClient,
        log: fixtures.log,
      };
      await enableAlertZeroInSpace(space);
      await prepareSpace(space);
      await pinModelToProxy({ ...space, proxyPort: startedProxy().getPort() });
      return space;
    };

    const teardown = async (esClient: EsClient, space: JourneySpace, seeded?: SeededHandoff) =>
      runCleanupSteps([
        {
          name: 'knowledge indicator',
          run: async () => {
            if (seeded) {
              await esClient.deleteByQuery({
                index: `ai-index-idx-${FORENSICS_AI_INDEX_ID}`,
                refresh: true,
                query: { term: { 'attributes.space_id': space.spaceId } },
                ignore_unavailable: true,
              });
            }
          },
        },
        {
          name: 'telemetry',
          run: async () => {
            if (seeded) {
              await esClient.deleteByQuery({
                index: 'logs-endpoint.events.process-default',
                refresh: true,
                query: {
                  terms: {
                    'agent.id': [seeded.endpoints.investigated, seeded.endpoints.other],
                  },
                },
                ignore_unavailable: true,
              });
            }
          },
        },
        {
          name: 'attack discovery alerts',
          run: async () => {
            // Resolved by name: an index cannot be deleted through its alias.
            const index = `.alerts-security.attack.discovery.alerts-${space.spaceId}`;
            const backing = Object.keys(
              await esClient.indices.get({ index, ignore_unavailable: true })
            );
            if (backing.length > 0) {
              await esClient.indices.delete({ index: backing });
            }
          },
        },
        { name: 'alerts index', run: () => deleteSpaceAlertsIndex(esClient, space.spaceId) },
        { name: 'space', run: () => space.apiClient.delete(`api/spaces/space/${space.spaceId}`) },
      ]);

    /**
     * Seeds the handoff, starts the forensics worker on the scripted model and runs the journey up
     * to the point `drive` returns, then follows the chain until it settles.
     */
    const runJourney = async ({
      space,
      analysis,
      drive,
      expectedFailed = [],
    }: {
      space: JourneySpace;
      analysis: (seeded: SeededHandoff) => StructuredAnswerPicker;
      drive?: (context: {
        seeded: SeededHandoff;
        trace: () => Promise<ChainTrace>;
      }) => Promise<void>;
      expectedFailed?: readonly string[];
    }): Promise<{
      trace: ChainTrace;
      seeded: SeededHandoff;
      toolCalls: string[];
    }> => {
      const seeded = await seedHandoff(space);
      const model = startScriptedModel({
        proxy: startedProxy(),
        log: space.log,
        pickStructuredAnswer: analysis(seeded),
        pickToolCall: pickCatalogToolCall,
      });
      try {
        const trace = await withWorker(
          { ...space, workerId: WORKER_ID, log: (message) => space.log.info(message) },
          async (worker) => {
            const readCurrent = async (): Promise<ChainTrace> => {
              const current = await readChain({ ...space, rootExecutionId: worker.executionId });
              if (!current) {
                throw new Error('The chain of the first execution was not readable');
              }
              return current;
            };
            if (drive) {
              try {
                await drive({ seeded, trace: readCurrent });
              } catch (error) {
                await logChain(space, await readCurrent());
                throw error;
              }
            }
            const settled = await followChain({
              ...space,
              rootExecutionId: worker.executionId,
              timeoutMs: CHAIN_TIMEOUT_MS,
            }).catch(async (error) => {
              // Names the run that did not settle.
              await logChain(space, await readCurrent());
              throw error;
            });
            await logChain(space, settled);
            const failed = settled.nodes.filter(
              ({ workflowId, status }) =>
                status === 'failed' && !expectedFailed.includes(workflowId)
            );
            expect(
              failed.map(({ workflowId }) => workflowId),
              'runs that failed without the journey expecting it'
            ).toStrictEqual([]);
            return settled;
          }
        );
        // Summary runs call the model outside the chain, so they finish before the model stops.
        await waitForSummaryRuns(space, CHAIN_TIMEOUT_MS);
        // Read before `stop()`, which clears the proxy's request list.
        expect(model.unansweredToolCalls).toStrictEqual([]);
        expect(model.unmatchedRequestCount()).toBe(0);
        return { trace, seeded, toolCalls: model.toolCalls };
      } finally {
        model.stop();
      }
    };

    /** Writes each run of the chain and the error of each of its failed steps to the test log. */
    const logChain = async (space: JourneySpace, trace: ChainTrace): Promise<void> => {
      for (const { executionId, workflowId, status } of trace.nodes) {
        space.log.info(`[j2b] ${workflowId} ${executionId} ${status}`);
        const execution = await readExecutionWithOutput(space, executionId);
        for (const step of execution?.stepExecutions ?? []) {
          if (step.error) {
            space.log.info(`[j2b]   ${step.stepId}: ${JSON.stringify(step.error).slice(0, 600)}`);
          }
        }
      }
    };

    /** The id the worker's per-space workflow is installed under. */
    const workerWorkflowId = ({ spaceId }: JourneySpace) => `${WORKER_ID}-${spaceId}`;

    /** Waits for a pending proposal on the Investigation and returns it. */
    const waitForPending = async (
      space: JourneySpace,
      investigationId: string,
      what: string,
      predicate: (proposal: ListedProposal) => boolean = () => true
    ): Promise<ListedProposal> =>
      waitFor(
        what,
        async () => {
          try {
            return pendingOf(await listProposals(space, investigationId)).find(predicate);
          } catch (error) {
            // The first read can land while the proposals index is still allocating its shard.
            if (String(error).includes('no_shard_available_action_exception')) {
              return undefined;
            }
            throw error;
          }
        },
        { timeoutMs: STEP_READ_TIMEOUT_MS }
      );

    /** Writes the record with the verdict the case asserted, `failed_closed` runs included. */
    const recordRun = async (
      space: JourneySpace,
      trace: ChainTrace,
      verdict: JourneyVerdict,
      scenarioId: string
    ) => {
      const { completeness } = await writeCompleteRunRecord(space, trace, verdict, {
        dir: path.join(os.tmpdir(), 'az-journey-j2b'),
        journey: 'j2b_forensics',
        scenarioId,
        incidentId: scenarioId,
        gitSha: process.env.BUILDKITE_COMMIT ?? 'local',
        modelPins: { model: 'scripted' },
        milestones: {},
      });
      expect(completeness).toMatchObject({ missing: [], not_listed: [] });
    };

    for (const action of DEFEND_ACTIONS) {
      apiTest(
        `defend ${action.id}: the model recommends ${action.workflowId} from the catalog and the action reaches the endpoint route`,
        async ({ apiClient, apiServices, esClient, log }) => {
          apiTest.setTimeout(TEST_TIMEOUT_MS);
          const space = await setupSpace({ apiClient, apiServices, esClient, log }, action.id);
          let seeded: SeededHandoff | undefined;
          try {
            const outcome = await runJourney({
              space,
              analysis: (handoff) =>
                pickAnalysisAnswer(
                  { kind: 'defend', action } satisfies AnalysisOutcome,
                  handoff.endpoints
                ),
              // The seeded host has no enrolled agent, so the approved action fails by design.
              expectedFailed: [action.workflowId],
              drive: async ({ seeded: handoff }) => {
                seeded = handoff;
                const proposal = await waitForPending(
                  space,
                  handoff.investigationId,
                  `the ${action.id} proposal`,
                  ({ actionWorkflowId }) => actionWorkflowId === action.workflowId
                );
                await decide({ ...space, proposalId: proposal.id, action: 'approve' });
                // The seeded host has no enrolled Defend agent, so the route answers the action as
                // failed and the gate re-offers it as a new pending proposal: that clone is
                // dismissed here, which is what lets the close gate ask.
                const failed = await waitFor(
                  `the ${action.id} proposal to settle as failed`,
                  async () =>
                    (await listProposals(space, handoff.investigationId)).find(
                      ({ id, status }) => id === proposal.id && status === 'failed'
                    ),
                  { timeoutMs: STEP_READ_TIMEOUT_MS }
                );
                expect(failed.id).toBe(proposal.id);
                const retry = await waitForPending(
                  space,
                  handoff.investigationId,
                  `the re-offered ${action.id} proposal`,
                  ({ id, actionWorkflowId }) =>
                    id !== proposal.id && actionWorkflowId === action.workflowId
                );
                await decide({ ...space, proposalId: retry.id, action: 'dismiss' });
                const close = await waitForPending(
                  space,
                  handoff.investigationId,
                  'the Close Investigation proposal',
                  ({ actionWorkflowId }) => actionWorkflowId === CLOSE_ACTION_WORKFLOW_ID
                );
                await decide({ ...space, proposalId: close.id, action: 'approve' });
              },
            });
            seeded = outcome.seeded;
            const verdict = await expectDefendOutcome({ space, outcome, action });
            await recordRun(space, outcome.trace, verdict, `defend_${action.id}`);
          } finally {
            await teardown(esClient, space, seeded);
          }
        }
      );
    }

    const expectDefendOutcome = async ({
      space,
      outcome,
      action,
    }: {
      space: JourneySpace;
      outcome: {
        trace: ChainTrace;
        seeded: SeededHandoff;
        toolCalls: string[];
      };
      action: DefendAction;
    }) => {
      const { trace, seeded, toolCalls } = outcome;
      // The model consulted the catalog.
      expect(toolCalls).toContain(ACTIONS_LIST_TOOL_NAME);

      const verdict = assertJourney(trace, {
        reached: [
          workerWorkflowId(space),
          RUN_ANALYSIS_WORKFLOW_ID,
          PROPOSAL_GATE_WORKFLOW_ID,
          CLOSE_GATE_WORKFLOW_ID,
          CREATE_PROPOSAL_WORKFLOW_ID,
          JOURNAL_NOTE_WORKFLOW_ID,
          CLOSE_ACTION_WORKFLOW_ID,
          CLOSE_ATTACK_WORKFLOW_ID,
        ],
        // The action fails: the seeded host has no enrolled agent to answer it.
        failedClosed: [action.workflowId],
      });
      expect(verdict.problems).toStrictEqual([]);

      // (a) The action workflow ran, with the proposal's input.
      const actionRun = runsOf(trace, action.workflowId)[0];
      expect(actionRun, `an execution of ${action.workflowId}`).toBeDefined();
      const actionExecution = await readExecutionWithOutput(space, actionRun.executionId);
      if (!actionExecution) {
        throw new Error(`Execution ${actionRun.executionId} was not readable`);
      }
      const actionInput = readRunInputs(actionExecution)?.actionInput as
        | Record<string, unknown>
        | undefined;
      expect(actionInput?.endpoint_ids).toStrictEqual([seeded.endpoints.investigated]);

      // (b) The endpoint route got the seeded host's agent id and the endpoint agent type.
      const dispatched = actionExecution.stepExecutions.find(({ stepId }) => stepId === 'dispatch');
      expect(dispatched, `the dispatch step of ${action.workflowId}`).toBeDefined();
      expect(readStepRequestBody(actionExecution, 'dispatch')).toMatchObject({
        endpoint_ids: [seeded.endpoints.investigated],
        agent_type: 'endpoint',
      });
      expect(
        JSON.stringify(dispatched?.input ?? {}),
        `the ${action.id} step sent no other host`
      ).not.toContain(seeded.endpoints.other);
      expect(String((dispatched?.input as { path?: string } | undefined)?.path)).toContain(
        `${DEFEND_ENDPOINT_PATH}${action.id}`
      );

      // (c) The seeded host has no enrolled Elastic Defend agent, so the route refuses it: the
      // action did not complete, and the proposal records that as its settled outcome.
      expect(actionRun.status).toBe('failed');
      expect(JSON.stringify(dispatched?.error ?? {})).toContain(
        'does not have Elastic Defend integration installed'
      );
      const proposals = await listProposals(space, seeded.investigationId);
      expect(
        proposals
          .filter(({ actionWorkflowId }) => actionWorkflowId === action.workflowId)
          .map(({ status }) => status)
      ).toStrictEqual(expect.arrayContaining(['failed', 'no_action']));
      // The action gets `actionInput` only, so the proposal's execution id is what ties them.
      expect(proposals.map(({ actionExecutionId }) => actionExecutionId)).toContain(
        actionRun.executionId
      );
      // No proposal on the Investigation names the other host's endpoint. The list is not empty:
      // the statuses asserted above come from it.
      expect(JSON.stringify(proposals)).not.toContain(seeded.endpoints.other);

      // The Close Investigation proposal ran the close action and closed the Investigation.
      expect(closeGateRuns(trace)).not.toHaveLength(0);
      const investigation = await readInvestigation(space, seeded.investigationId);
      expect((investigation.metadata as Record<string, unknown> | undefined)?.status).toBe(
        'closed'
      );
      return verdict;
    };

    apiTest(
      'benign: a not_an_incident verdict raises no containment proposal and still asks to close',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const space = await setupSpace({ apiClient, apiServices, esClient, log }, 'benign');
        let seeded: SeededHandoff | undefined;
        try {
          const outcome = await runJourney({
            space,
            analysis: (handoff) => pickAnalysisAnswer({ kind: 'benign' }, handoff.endpoints),
            drive: async ({ seeded: handoff }) => {
              seeded = handoff;
              // Nothing to contain: the only proposal is the always-gated close question.
              const close = await waitForPending(
                space,
                handoff.investigationId,
                'the Close Investigation proposal',
                ({ actionWorkflowId }) => actionWorkflowId === CLOSE_ACTION_WORKFLOW_ID
              );
              await decide({ ...space, proposalId: close.id, action: 'dismiss' });
            },
          });
          seeded = outcome.seeded;
          const proposals = await listProposals(space, outcome.seeded.investigationId);
          // The list is not empty, so the absence of containment proposals below means something.
          expect(proposals.map(({ actionWorkflowId }) => actionWorkflowId)).toContain(
            CLOSE_ACTION_WORKFLOW_ID
          );
          expect(
            proposals.filter(({ actionWorkflowId }) =>
              DEFEND_ACTIONS.some(({ workflowId }) => workflowId === actionWorkflowId)
            )
          ).toStrictEqual([]);
          for (const { workflowId } of DEFEND_ACTIONS) {
            expect(runsOf(outcome.trace, workflowId), `${workflowId} ran`).toHaveLength(0);
          }
          expect(runsOf(outcome.trace, PROPOSAL_GATE_WORKFLOW_ID)).toHaveLength(0);
          const verdict = assertJourney(outcome.trace, {
            reached: [workerWorkflowId(space), RUN_ANALYSIS_WORKFLOW_ID, CLOSE_GATE_WORKFLOW_ID],
            skipped: DEFEND_ACTIONS.map(({ workflowId }) => workflowId),
          });
          expect(verdict.problems).toStrictEqual([]);
          await recordRun(space, outcome.trace, verdict, 'benign_no_proposal');
        } finally {
          await teardown(esClient, space, seeded);
        }
      }
    );

    apiTest(
      'dismissed: a dismissed containment proposal runs no action',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const space = await setupSpace({ apiClient, apiServices, esClient, log }, 'dismissed');
        const [action] = DEFEND_ACTIONS;
        let seeded: SeededHandoff | undefined;
        try {
          const outcome = await runJourney({
            space,
            analysis: (handoff) =>
              pickAnalysisAnswer(
                { kind: 'defend', action } satisfies AnalysisOutcome,
                handoff.endpoints
              ),
            drive: async ({ seeded: handoff }) => {
              seeded = handoff;
              const proposal = await waitForPending(
                space,
                handoff.investigationId,
                'the containment proposal',
                ({ actionWorkflowId }) => actionWorkflowId === action.workflowId
              );
              await decide({ ...space, proposalId: proposal.id, action: 'dismiss' });
              const close = await waitForPending(
                space,
                handoff.investigationId,
                'the Close Investigation proposal',
                ({ actionWorkflowId }) => actionWorkflowId === CLOSE_ACTION_WORKFLOW_ID
              );
              await decide({ ...space, proposalId: close.id, action: 'dismiss' });
            },
          });
          seeded = outcome.seeded;
          expect(runsOf(outcome.trace, action.workflowId), `${action.workflowId} ran`).toHaveLength(
            0
          );
          const proposals = await listProposals(space, outcome.seeded.investigationId);
          expect(proposals.length).toBeGreaterThan(1);
          expect(proposals.every(isDecided)).toBe(true);
          expect(
            proposals.find(({ actionWorkflowId }) => actionWorkflowId === action.workflowId)
          ).toMatchObject({ decision: 'dismissed', status: 'no_action' });
          // Dismissing the close question keeps the Investigation open.
          const investigation = await readInvestigation(space, outcome.seeded.investigationId);
          expect((investigation.metadata as Record<string, unknown> | undefined)?.status).toBe(
            'open'
          );
          const verdict = assertJourney(outcome.trace, {
            reached: [workerWorkflowId(space), RUN_ANALYSIS_WORKFLOW_ID, CLOSE_GATE_WORKFLOW_ID],
            skipped: [action.workflowId],
          });
          expect(verdict.problems).toStrictEqual([]);
          await recordRun(space, outcome.trace, verdict, 'dismissed_no_action');
        } finally {
          await teardown(esClient, space, seeded);
        }
      }
    );

    apiTest(
      'invalid: an action input that breaks the catalog schema fails closed and proposes nothing',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const space = await setupSpace({ apiClient, apiServices, esClient, log }, 'invalid');
        let seeded: SeededHandoff | undefined;
        try {
          const outcome = await runJourney({
            space,
            analysis: (handoff) => pickAnalysisAnswer({ kind: 'invalid' }, handoff.endpoints),
            // The Proposals service refuses the input, so the creating runs fail.
            expectedFailed: [CREATE_PROPOSAL_WORKFLOW_ID, 'system-create-proposal'],
          });
          seeded = outcome.seeded;
          // Fail closed: no defend action ran, and the run is recorded as failed closed rather
          // than crashing the chain.
          for (const { workflowId } of DEFEND_ACTIONS) {
            expect(runsOf(outcome.trace, workflowId), `${workflowId} ran`).toHaveLength(0);
          }
          const verdict = assertJourney(outcome.trace, {
            reached: [workerWorkflowId(space), RUN_ANALYSIS_WORKFLOW_ID],
            skipped: DEFEND_ACTIONS.map(({ workflowId }) => workflowId),
            failedClosed: [CREATE_PROPOSAL_WORKFLOW_ID],
          });
          expect(verdict.problems).toStrictEqual([]);
          expect(await listProposals(space, outcome.seeded.investigationId)).toStrictEqual([]);
          await recordRun(space, outcome.trace, verdict, 'invalid_failed_closed');
        } finally {
          await teardown(esClient, space, seeded);
        }
      }
    );
  }
);
