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
  assertJourney,
  decide,
  isChainSettled,
  poll,
  readChain,
  runsOf,
  withWorker,
  writeRunRecord,
  INTERNAL_V1_HEADERS,
  PUBLIC_API_HEADERS,
  type ChainTrace,
  type JourneyVerdict,
  type SpaceArgs,
} from '@kbn/alertzero-journey-harness';
import {
  ALERTZERO_BALANCED_INFERENCE_FEATURE_ID,
  ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID,
  ALERTZERO_FRONTIER_INFERENCE_FEATURE_ID,
  SYSTEM_SECURITY_WORKER_HUNT_CONTINUOUS_THREAT_HUNT_ID,
} from '@kbn/alertzero-common';
import { PROPOSALS_INTERNAL_URL, type ListProposalsResponse } from '@kbn/proposals-common';
import {
  apiTest,
  getPlaywrightTagsFor,
  pinModelToProxy,
  runCleanupSteps,
  setDefaultIndexInSpace,
  setupHuntPrerequisites,
  startReviewHarness,
  withHuntHeaders,
} from '../../../scout_alertzero/api/fixtures';
import {
  cleanUpHunt,
  huntSeedNames,
  readInvestigation,
  waitForSummaryRuns,
  INVALID_EXTRACTION,
  SUMMARY_TOOL,
  WRITTEN_SUMMARY,
  readReportEvidence,
  seedHunt,
  startHuntModel,
} from '../../../scout_alertzero/api/fixtures/journeys/j3';
import { waitForSemanticInference } from '../../../scout_alertzero/api/fixtures/journeys/j2b';

const WORKER_ID = SYSTEM_SECURITY_WORKER_HUNT_CONTINUOUS_THREAT_HUNT_ID;
const FIND_INVESTIGATION_ID = 'system-security-hunt-find-or-create-investigation';
const HUNT_ID = 'system-security-hunt-execute';
const PACKAGE_ID = 'system-security-hunt-package-report';
const GATE_ID = 'system-security-hunt-proposal-gate';
const CREATE_PROPOSAL_ID = 'system-create-alertzero-proposal';
const JOURNAL_NOTE_ID = 'system-alertzero-journal-note';
const ACTION_PREFIX = 'system-alertzero-action-';

const SWEEP = [WORKER_ID, FIND_INVESTIGATION_ID, HUNT_ID, PACKAGE_ID, JOURNAL_NOTE_ID];
const PROPOSED = [...SWEEP, GATE_ID, CREATE_PROPOSAL_ID];

const TEST_TIMEOUT_MS = 600_000;
const CHAIN_TIMEOUT_MS = 240_000;
const INFERENCE_READY_TIMEOUT_MS = 600_000;
const RUN_RECORD_DIR =
  process.env.AZ_JOURNEY_RUN_RECORD_DIR ?? path.join(os.tmpdir(), 'az-journey-j3');

interface CaseResult {
  trace: ChainTrace;
  verdict: JourneyVerdict;
  hunt: Record<string, unknown>;
  packaging: Record<string, unknown>;
  proposals: ListProposalsResponse['proposals'];
  answeredSchemas: string[];
  answeredToolCalls: string[];
  investigationId: string;
  investigation: Awaited<ReturnType<typeof readInvestigation>>;
  evidence: { last_hunted_at?: string } | undefined;
}

apiTest.describe(
  'J3 hunt - proposal journey',
  { tag: [...getPlaywrightTagsFor('stateful', 'classic', 'local')] },
  () => {
    let adminHeaders: Record<string, string>;
    let llmProxy: LlmProxy | undefined;
    let stopHarness: (() => void) | undefined;

    apiTest.beforeAll(async ({ samlAuth, esClient, log }) => {
      // The seeded report has semantic_text fields, which a fresh cluster rejects until ELSER is up.
      apiTest.setTimeout(INFERENCE_READY_TIMEOUT_MS + 60_000);
      await waitForSemanticInference(esClient, { timeoutMs: INFERENCE_READY_TIMEOUT_MS });
      const harness = await startReviewHarness({ samlAuth, log });
      adminHeaders = withHuntHeaders(harness.adminHeaders);
      llmProxy = harness.proxy;
      stopHarness = harness.stop;
    });

    apiTest.afterAll(() => {
      stopHarness?.();
    });

    const readOutput = async (
      space: SpaceArgs,
      trace: ChainTrace,
      workflowId: string
    ): Promise<Record<string, unknown>> => {
      const run = runsOf(trace, workflowId)[0];
      if (!run) {
        return {};
      }
      const response = await space.apiClient.get<{
        context?: { output?: Record<string, unknown> };
        output?: Record<string, unknown>;
      }>(`/s/${space.spaceId}/api/workflows/executions/${run.executionId}?includeOutput=true`, {
        headers: { ...space.headers, ...PUBLIC_API_HEADERS },
        responseType: 'json',
      });
      expect(response.statusCode, `Read the ${workflowId} execution`).toBe(200);
      return response.body.output ?? response.body.context?.output ?? {};
    };

    /** Returns undefined on a server error: the first Proposal creates the index, and the list
     * route answers 500 until its shard is active. */
    const readProposals = async (
      space: SpaceArgs
    ): Promise<ListProposalsResponse['proposals'] | undefined> => {
      const listed = await space.apiClient.get<ListProposalsResponse>(
        `/s/${space.spaceId}${PROPOSALS_INTERNAL_URL}`,
        { headers: { ...space.headers, ...INTERNAL_V1_HEADERS }, responseType: 'json' }
      );
      if (
        listed.statusCode === 500 &&
        JSON.stringify(listed.body).includes('no_shard_available_action_exception')
      ) {
        return undefined;
      }
      expect(listed.statusCode, 'List the proposals').toBe(200);
      return listed.body.proposals;
    };

    const listProposals = async (space: SpaceArgs): Promise<ListProposalsResponse['proposals']> =>
      poll('the proposals to be listed', () => readProposals(space), {
        timeoutMs: CHAIN_TIMEOUT_MS,
      });

    const runJourneyCase = async (
      apiClient: SpaceArgs['apiClient'],
      {
        fixtures: { apiServices, esClient, log },
        name,
        malicious,
        invalidExtraction,
        decision,
        reached,
        skipped,
      }: {
        fixtures: {
          apiServices: {
            spaces: {
              create: (args: { id: string; name: string }) => Promise<unknown>;
              delete: (id: string) => Promise<unknown>;
            };
          };
          esClient: EsClient;
          log: Parameters<typeof startReviewHarness>[0]['log'];
        };
        name: string;
        malicious: boolean;
        invalidExtraction?: boolean;
        decision?: 'approve' | 'dismiss';
        reached: readonly string[];
        skipped?: readonly string[];
      }
    ): Promise<CaseResult> => {
      const suffix = `${name}-${Date.now()}`;
      const spaceId = `scout-journey-j3-${suffix}`;
      const space: SpaceArgs = { apiClient, headers: adminHeaders, spaceId };
      const seed = huntSeedNames(suffix);
      const milestones: Record<string, string> = {};
      const milestone = (key: string): void => {
        milestones[key] = new Date().toISOString();
      };
      const proxy = llmProxy;
      if (!proxy) {
        throw new Error('The LLM proxy did not start');
      }
      let model: ReturnType<typeof startHuntModel> | undefined;
      try {
        await apiServices.spaces.create({ id: spaceId, name: spaceId });
        const scripted = startHuntModel({
          proxy,
          log,
          invalidExtraction: invalidExtraction ? seed : undefined,
        });
        model = scripted;

        const outcome = await withWorker(
          {
            ...space,
            workerId: WORKER_ID,
            prerequisites: async () => {
              const prerequisites = await setupHuntPrerequisites(space);
              await pinModelToProxy({
                ...space,
                proxyPort: proxy.getPort(),
                featureIds: [
                  ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID,
                  ALERTZERO_BALANCED_INFERENCE_FEATURE_ID,
                  ALERTZERO_FRONTIER_INFERENCE_FEATURE_ID,
                ],
              });
              await setDefaultIndexInSpace({ ...space, patterns: [seed.dataStream] });
              await seedHunt({ esClient, spaceId, seed, malicious });
              milestone('seeded');
              return prerequisites;
            },
            log: (message) => log.info(message),
          },
          async (worker) => {
            milestone('worker_started');
            const readJourney = async (): Promise<ChainTrace | undefined> => {
              const chain = await readChain({ ...space, rootExecutionId: worker.executionId });
              return (
                chain && {
                  ...chain,
                  nodes: chain.nodes.map((node) =>
                    node.executionId === worker.executionId
                      ? { ...node, workflowId: WORKER_ID }
                      : node
                  ),
                }
              );
            };
            if (decision) {
              const pending = await poll(
                'the sweep to raise a pending proposal',
                async () => {
                  const found = (await readProposals(space))?.filter(
                    ({ status }) => status === 'pending'
                  );
                  return found?.length ? found : undefined;
                },
                { timeoutMs: CHAIN_TIMEOUT_MS }
              );
              expect(pending).toHaveLength(1);
              milestone('proposal_pending');
              // Read the summary before the decision: closing the Investigation overwrites it.
              // A summary run ends `completed` when its model call failed, so the text is read.
              await poll(
                'the model-written summary on the Investigation',
                async () => {
                  const { metadata } = await readInvestigation(space, pending[0].conversationId);
                  return metadata?.summary === WRITTEN_SUMMARY ? true : undefined;
                },
                { timeoutMs: CHAIN_TIMEOUT_MS }
              );
              milestone('summarized');
              await decide({ ...space, proposalId: pending[0].id, action: decision });
              milestone('decided');
            }
            const trace = await poll(
              `the journey's chain to settle`,
              async () => {
                const current = await readJourney();
                const swept =
                  current && runsOf(current, PACKAGE_ID).length > 0 && isChainSettled(current);
                return swept ? current : undefined;
              },
              { timeoutMs: CHAIN_TIMEOUT_MS }
            );
            milestone('chain_settled');
            const summaryStatuses = await waitForSummaryRuns(space);
            expect(summaryStatuses).toStrictEqual(summaryStatuses.map(() => 'completed'));
            const investigationId = String(
              (await readOutput(space, trace, FIND_INVESTIGATION_ID)).investigationConversationId
            );
            return {
              trace,
              investigationId,
              investigation: await readInvestigation(space, investigationId),
              hunt: await readOutput(space, trace, HUNT_ID),
              packaging: await readOutput(space, trace, PACKAGE_ID),
              proposals: await listProposals(space),
              evidence: await readReportEvidence({ esClient, spaceId, reportId: seed.reportId }),
            };
          }
        );

        const verdict = assertJourney(outcome.trace, { reached, skipped });
        const statuses = outcome.trace.nodes.map(
          ({ workflowId, executionId, status }) => `${workflowId} ${executionId} ${status}`
        );
        log.info(
          `J3 ${name}: ${JSON.stringify({
            statuses,
            hunt: outcome.hunt,
            packaging: outcome.packaging,
          })}`
        );
        await writeRunRecord(outcome.trace, verdict, {
          dir: RUN_RECORD_DIR,
          journey: 'j3_hunt',
          scenarioId: name,
          incidentId: seed.reportId,
          gitSha: process.env.BUILDKITE_COMMIT ?? 'local',
          modelPins: { model: 'scripted' },
          milestones,
          quality: {
            statuses,
            failClosed: outcome.trace.nodes.some(({ status }) => status === 'failed')
              ? 'failed_closed'
              : outcome.hunt.status === 'success'
                ? undefined
                : `hunt_status: ${String(outcome.hunt.status)}`,
          },
        });

        expect(scripted.unansweredToolCalls).toStrictEqual([]);
        expect(scripted.unmatchedRequestCount()).toBe(0);
        expect(verdict.passed, verdict.problems.join('; ')).toBe(true);
        return {
          ...outcome,
          verdict,
          answeredSchemas: scripted.answeredSchemas,
          answeredToolCalls: scripted.answeredToolCalls,
        };
      } finally {
        model?.stop();
        await runCleanupSteps([
          { name: 'the seeded report and telemetry', run: () => cleanUpHunt({ esClient, seed }) },
          { name: `the space ${spaceId}`, run: () => apiServices.spaces.delete(spaceId) },
        ]);
      }
    };

    apiTest(
      'a matching report raises a proposal that completes on approval',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const result = await runJourneyCase(apiClient, {
          fixtures: { apiServices, esClient, log },
          name: 'approve',
          malicious: true,
          decision: 'approve',
          reached: PROPOSED,
        });
        expect(result.hunt).toMatchObject({ status: 'success', hit: true });
        expect(result.answeredSchemas).toContain('candidates');
        // The seeded host has no Defend agent, so the one Proposal is a recommendation with no
        // action: approving it records the decision and runs nothing.
        expect(result.proposals).toHaveLength(1);
        expect(result.proposals[0]).toMatchObject({
          conversationId: result.investigationId,
          decision: 'approved',
          status: 'no_action',
        });
        expect(result.proposals[0].actionWorkflowId).toBeUndefined();
        expect(
          result.trace.nodes.filter(({ workflowId }) => workflowId.startsWith(ACTION_PREFIX))
        ).toStrictEqual([]);
        expect(result.investigation.attachments?.map(({ type }) => type)).toStrictEqual(
          expect.arrayContaining(['security.threat', 'security.significant_security_event'])
        );
        expect(result.answeredToolCalls).toContain(SUMMARY_TOOL);
        expect(result.evidence?.last_hunted_at).toBeDefined();
      }
    );

    apiTest(
      'benign telemetry raises no proposal',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const result = await runJourneyCase(apiClient, {
          fixtures: { apiServices, esClient, log },
          name: 'benign',
          malicious: false,
          reached: SWEEP,
          skipped: [GATE_ID, CREATE_PROPOSAL_ID],
        });
        expect(result.hunt).toMatchObject({ status: 'success', hit: false });
        expect(result.proposals).toStrictEqual([]);
        expect(result.answeredToolCalls).not.toContain(SUMMARY_TOOL);
        expect(result.evidence?.last_hunted_at).toBeDefined();
      }
    );

    apiTest(
      'a dismissed proposal runs no action',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const result = await runJourneyCase(apiClient, {
          fixtures: { apiServices, esClient, log },
          name: 'dismiss',
          malicious: true,
          decision: 'dismiss',
          reached: PROPOSED,
        });
        expect(
          result.proposals.map(({ status, decision }) => ({ status, decision }))
        ).toStrictEqual([{ status: 'no_action', decision: 'dismissed' }]);
        expect(
          result.trace.nodes.filter(({ workflowId }) => workflowId.startsWith(ACTION_PREFIX))
        ).toStrictEqual([]);
      }
    );

    apiTest(
      'invalid model output fails closed',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const result = await runJourneyCase(apiClient, {
          fixtures: { apiServices, esClient, log },
          name: 'invalid-output',
          malicious: false,
          invalidExtraction: true,
          reached: SWEEP,
          skipped: [GATE_ID, CREATE_PROPOSAL_ID],
        });
        expect(result.answeredSchemas).toContain(INVALID_EXTRACTION);
        expect(result.answeredToolCalls.length).toBeGreaterThan(0);
        expect(result.hunt).toMatchObject({ status: 'partial', hit: false });
        expect(result.proposals).toStrictEqual([]);
        expect(result.evidence?.last_hunted_at).toBeUndefined();
      }
    );
  }
);
