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
  cleanUpHunt,
  CLOSE_INVESTIGATION_ACTION_WORKFLOW_ID,
  decide,
  expectStatus,
  isChainSettled,
  isComplete,
  poll,
  proposalsOfInvestigation,
  readChain,
  readExecutionWithOutput,
  readHuntSupplyRuns,
  readLaterTicks,
  realModel,
  runsOf,
  SUMMARY_WORKFLOW_ID,
  withWorker,
  writeRunRecord,
  type ChainNode,
  type ChainTrace,
  type SpaceArgs,
} from '@kbn/alertzero-journey-harness';
import {
  ALERTZERO_ACTIONS_URL,
  ALERTZERO_BALANCED_INFERENCE_FEATURE_ID,
  ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID,
  ALERTZERO_FRONTIER_INFERENCE_FEATURE_ID,
  SYSTEM_SECURITY_WORKER_HUNT_CONTINUOUS_THREAT_HUNT_ID,
  type ListActionsResponse,
} from '@kbn/alertzero-common';
import type { EsClient } from '@kbn/scout';
import { evaluate, tags } from '../src/evaluate';
import { recordingFailedRun, type JourneyTrace } from '../src/failed_run_record';
import {
  containmentActionIds,
  DEFEND_WORKFLOW_IDS,
  J2B_TIME_BUDGET,
  type FailedRun,
} from '../src/j2b_quality';
import { j3Problems, nextHuntDecisions, readHunt, type HuntProposal } from '../src/j3_quality';
import { j3Seed } from '../src/j3_seed';
import { resolvePricing } from '../src/pricing';
import { readSummaryRuns } from '../src/summary_runs';
import { addSummaryUsage, addTokenUsage, HUNT_USAGE } from '../src/token_usage';

const FIRST_EXECUTION_TIMEOUT_MS = 90_000;
const INFERENCE_READY_TIMEOUT_MS = 8 * 60_000;
const SEED_REQUEST = { requestTimeout: 120_000 };
/** What the report index's `semantic_text` fields embed with. */
const ELSER_INFERENCE_ID = '.elser-2-elasticsearch';

const WORKER_ID = SYSTEM_SECURITY_WORKER_HUNT_CONTINUOUS_THREAT_HUNT_ID;
const HUNT_ID = HUNT_USAGE.workflowId;
const FIND_INVESTIGATION_ID = 'system-security-hunt-find-or-create-investigation';
const PACKAGE_ID = 'system-security-hunt-package-report';
const GATE_ID = 'system-security-hunt-proposal-gate';
const CREATE_PROPOSAL_ID = 'system-create-alertzero-proposal';
const FEATURE_IDS = [
  ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID,
  ALERTZERO_BALANCED_INFERENCE_FEATURE_ID,
  ALERTZERO_FRONTIER_INFERENCE_FEATURE_ID,
];
const RUN_RECORD_DIR =
  process.env.ALERTZERO_JOURNEY_RUN_RECORD_DIR ?? path.join(os.tmpdir(), 'az-journeys');
const DEFEND_IDS: readonly string[] = Object.values(DEFEND_WORKFLOW_IDS);

/** The action catalog as the running Kibana serves it. */
const readCatalog = async (space: SpaceArgs) => {
  const response = await space.apiClient.get<ListActionsResponse>(
    `s/${space.spaceId}${ALERTZERO_ACTIONS_URL}`,
    { headers: space.headers, responseType: 'json' }
  );
  expectStatus('List the action catalog', response);
  return response.body.actions.map(({ workflowId, category }) => ({
    workflowId,
    category: category ?? 'none',
  }));
};

const failedDefendNodes = (trace: ChainTrace): ChainNode[] =>
  trace.nodes.filter(
    ({ workflowId, status }) => status === 'failed' && DEFEND_IDS.includes(workflowId)
  );

/** The output of a run, or undefined without the run. */
const readOutput = async (space: SpaceArgs, node: ChainNode | undefined): Promise<unknown> => {
  if (!node) return undefined;
  const execution = (await readExecutionWithOutput(space, node.executionId)) as
    | { output?: unknown; context?: { output?: unknown } }
    | undefined;
  return execution?.output ?? execution?.context?.output;
};

/** A failed run with the errors of its steps, without them when the run cannot be read. */
const readFailedRun = async (space: SpaceArgs, node: ChainNode): Promise<FailedRun> => {
  const { executionId, workflowId, status } = node;
  const execution = await readExecutionWithOutput(space, executionId).catch(() => undefined);
  return {
    executionId,
    workflowId,
    status,
    error: execution
      ? JSON.stringify(execution.stepExecutions.flatMap(({ error }) => (error ? [error] : [])))
      : undefined,
  };
};

const waitForReportInference = async (esClient: EsClient) =>
  poll(
    'the ELSER inference endpoint to answer',
    async () =>
      esClient.inference
        .inference({ inference_id: ELSER_INFERENCE_ID, input: 'warm up' }, SEED_REQUEST)
        .then(() => true)
        .catch(() => undefined),
    { timeoutMs: INFERENCE_READY_TIMEOUT_MS }
  );

evaluate.describe(
  'AlertZero journey J3 - Continuous Threat Hunt',
  { tag: tags.stateful.classic },
  () => {
    evaluate(
      'reported_behavior_present: hunts the reported behavior on a real model',
      async ({ journeySpace, esClient, log }) => {
        // Shared by every wait below; see J2B_TIME_BUDGET for the sum.
        const deadline = Date.now() + J2B_TIME_BUDGET.chainDeadlineMs;
        const milestones: Record<string, string> = {};
        const seed = j3Seed();
        const space = await journeySpace({
          prefix: 'eval-j3',
          featureIds: FEATURE_IDS,
          indexPatterns: [seed.dataStream],
        });
        const { spaceId } = space;
        const gitSha =
          process.env.BUILDKITE_COMMIT ??
          execSync('git rev-parse HEAD', { cwd: __dirname }).toString().trim();
        const model = realModel({ connectorId: space.connectorId, modelId: space.inferenceId });
        const pricing = resolvePricing(space.inferenceId);
        const recordInput = () => ({
          dir: RUN_RECORD_DIR,
          journey: 'j3_hunt',
          scenarioId: 'reported_behavior_present',
          incidentId: seed.reportId,
          gitSha,
          modelPins: { ...model.pins, features: FEATURE_IDS.join(',') },
          milestones,
          pricePerMTokens: pricing.pricePerMTokens,
          quality: { pricing: pricing.record },
        });

        const journeyRun = async ({ keep, guard, recorded }: JourneyTrace) => {
          await waitForReportInference(esClient);
          const bulk = await esClient.bulk(
            {
              refresh: 'wait_for',
              operations: [...seed.events, seed.report(spaceId)].flatMap(
                ({ index, id, document }) => [{ create: { _index: index, _id: id } }, document]
              ),
            },
            SEED_REQUEST
          );
          expect(bulk.items.filter((item) => item.create?.error)).toStrictEqual([]);
          const catalog = await readCatalog(space);
          milestones.seeded = new Date().toISOString();

          const attempted = new Set<string>();
          const approved: string[] = [];
          const dismissed: Array<{ id: string; kind: string }> = [];
          const decisionErrors: string[] = [];
          let containmentApprovals = 0;
          let investigationId: string | undefined;
          const followed = await withWorker(
            {
              ...space,
              workerId: WORKER_ID,
              timeoutMs: FIRST_EXECUTION_TIMEOUT_MS,
              settleTimeoutMs: J2B_TIME_BUDGET.settleMs,
            },
            guard(async (worker: { executionId: string }) => {
              const shortReadCounts = new Map<string, number>();
              return poll(
                `the chain of ${worker.executionId} to be readable`,
                async () => {
                  const read = await readChain({
                    ...space,
                    rootExecutionId: worker.executionId,
                    shortReadCounts,
                  });
                  if (!read) return undefined;
                  // The root runs under the space's copy of the worker workflow.
                  const trace = {
                    ...read,
                    nodes: read.nodes.map((node) =>
                      node.executionId === worker.executionId
                        ? { ...node, workflowId: WORKER_ID }
                        : node
                    ),
                  };
                  keep(trace);
                  try {
                    const found = (await readOutput(
                      space,
                      runsOf(trace, FIND_INVESTIGATION_ID)[0]
                    )) as { investigationConversationId?: string } | undefined;
                    investigationId ??= found?.investigationConversationId;
                    const proposals = investigationId
                      ? await proposalsOfInvestigation({
                          ...space,
                          conversationId: investigationId,
                        })
                      : undefined;
                    const decisions = nextHuntDecisions({
                      proposals: proposals ?? [],
                      failedRunIds: failedDefendNodes(trace).map((node) => node.executionId),
                      containmentIds: containmentActionIds(
                        catalog,
                        CLOSE_INVESTIGATION_ACTION_WORKFLOW_ID
                      ),
                      closeActionId: CLOSE_INVESTIGATION_ACTION_WORKFLOW_ID,
                      attempted,
                      approvedCount: containmentApprovals,
                    });
                    for (const { proposalId, action, kind } of decisions) {
                      if (Date.now() > deadline) break;
                      attempted.add(proposalId);
                      await decide({ ...space, proposalId, action });
                      if (action === 'approve') {
                        approved.push(proposalId);
                        if (kind === 'containment') containmentApprovals += 1;
                      } else {
                        dismissed.push({ id: proposalId, kind });
                      }
                      milestones.decided = new Date().toISOString();
                    }
                  } catch (error) {
                    // Kept for the record; the verdict then names what did not run.
                    decisionErrors.push(String(error));
                  }
                  return isChainSettled(trace) || Date.now() > deadline ? trace : undefined;
                },
                // Past the deadline only an unreadable chain is left to wait for.
                { timeoutMs: Math.max(deadline - Date.now(), 0) + J2B_TIME_BUDGET.settleMs }
              );
            })
          );
          milestones.chain_followed = new Date().toISOString();

          const readErrors: string[] = [];
          const read = async <T>(what: string, fn: () => Promise<T>): Promise<T | undefined> => {
            try {
              return await fn();
            } catch (error) {
              readErrors.push(`${what}: ${String(error)}`);
              return undefined;
            }
          };
          const huntOutput = await read('the hunt run', () =>
            readOutput(space, runsOf(followed, HUNT_ID)[0])
          );
          const proposals: HuntProposal[] | undefined = investigationId
            ? await read('the proposals', () =>
                proposalsOfInvestigation({ ...space, conversationId: investigationId })
              )
            : [];
          const summaryRuns = await read(SUMMARY_WORKFLOW_ID, () =>
            readSummaryRuns(space, String(milestones.seeded), J2B_TIME_BUDGET.summaryMs)
          );
          const failedDefendRuns: FailedRun[] = [];
          for (const node of failedDefendNodes(followed)) {
            failedDefendRuns.push(await readFailedRun(space, node));
          }

          const hunt = readHunt(huntOutput);
          const journey = assertJourney(followed, {
            reached: [
              WORKER_ID,
              FIND_INVESTIGATION_ID,
              HUNT_ID,
              PACKAGE_ID,
              GATE_ID,
              CREATE_PROPOSAL_ID,
            ],
            failedClosed: [...new Set(failedDefendRuns.map(({ workflowId }) => workflowId))],
          });
          // What the model did comes first, so a failure says it before the workflows it cost.
          const problems = [
            ...j3Problems({
              hunt,
              seededHost: seed.seededHost,
              runs: followed.nodes,
              failedDefendRuns,
              proposals,
              approvedProposalIds: approved,
              investigationId,
            }),
            ...journey.problems,
          ];

          const hunted = await addTokenUsage({
            esClient,
            trace: followed,
            spaceId,
            since: milestones.seeded,
            model: space.inferenceId,
            source: HUNT_USAGE,
          });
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
              timeoutMs: J2B_TIME_BUDGET.laterTicksMs,
              onUnfinished: (message) => readErrors.push(`later worker ticks: ${message}`),
            })
          );
          const supply = await read('the threat intelligence supply runs', () =>
            readHuntSupplyRuns(space, { timeoutMs: J2B_TIME_BUDGET.settleMs })
          );
          const nodes = [
            ...hunted.trace.nodes,
            ...(ticks ?? []),
            ...(supply ?? []),
            ...summary.nodes,
          ];
          const completeness = await checkCompleteness(space, nodes);
          // The summary runs cost money too, so the record holds them; the verdict does not.
          const { file } = await writeRunRecord(
            { ...hunted.trace, nodes },
            { ...journey, problems, passed: problems.length === 0 },
            {
              ...recordInput(),
              completeness,
              sharedUsage: summary.sharedUsage,
              partialTrace: summary.partialTrace,
              quality: {
                hunt,
                seeded_host: seed.seededHost,
                benign_host: seed.benignHost,
                hunt_usage: hunted.record,
                summary_usage: summary.record,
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
          await cleanUpHunt({ esClient, seed });
        }
      }
    );
  }
);
