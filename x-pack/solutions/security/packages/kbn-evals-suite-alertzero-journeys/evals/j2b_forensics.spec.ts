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
  CLOSE_INVESTIGATION_ACTION_WORKFLOW_ID,
  createAlertsIndex,
  createHandedOffInvestigation,
  decide,
  expectStatus,
  FORENSICS_CLOSE_GATE_WORKFLOW_ID,
  FORENSICS_PROPOSAL_GATE_WORKFLOW_ID,
  FORENSICS_RUN_ANALYSIS_WORKFLOW_ID,
  isChainSettled,
  J2A_FEATURE_IDS,
  poll,
  prepareGeneration,
  proposalsOfInvestigation,
  PROPOSAL_GATE_WORKFLOW_ID,
  readChain,
  readExecutionWithOutput,
  readInvestigation,
  readStepOutput,
  realModel,
  runsOf,
  SUMMARY_WORKFLOW_ID,
  withWorker,
  writeRunRecord,
  checkCompleteness,
  readLaterTicks,
  isComplete,
  type ChainNode,
  type ChainTrace,
  type SpaceArgs,
} from '@kbn/alertzero-journey-harness';
import {
  ALERTZERO_ACTIONS_URL,
  SYSTEM_SECURITY_WORKER_FORENSICS_ENDPOINT_ANALYSIS_ID,
  type ListActionsResponse,
} from '@kbn/alertzero-common';
import type { EsClient } from '@kbn/scout';
import { evaluate, tags } from '../src/evaluate';
import { recordingFailedRun, type JourneyTrace } from '../src/failed_run_record';
import {
  actionsListUse,
  DEFEND_WORKFLOW_IDS,
  j2bProblems,
  J2B_TIME_BUDGET,
  j2bQuality,
  nextDecisions,
  readAnalysis,
  containmentActionIds,
  type FailedRun,
} from '../src/j2b_quality';
import {
  attackDiscoveryAlertsAlias,
  detectionAlertsAlias,
  j2bSeed,
  KI_INDEX,
  OTHER_HOST,
  type SeedDocument,
} from '../src/j2b_seed';
import { resolvePricing } from '../src/pricing';
import { readSummaryRuns } from '../src/summary_runs';
import { addSummaryUsage } from '../src/token_usage';

const FIRST_EXECUTION_TIMEOUT_MS = 90_000;
const AGENT_EXECUTIONS_INDEX = '.chat-agent-executions';
const WORKER_ID = SYSTEM_SECURITY_WORKER_FORENSICS_ENDPOINT_ANALYSIS_ID;
const RUN_RECORD_DIR =
  process.env.ALERTZERO_JOURNEY_RUN_RECORD_DIR ?? path.join(os.tmpdir(), 'az-journeys');
const DEFEND_IDS: readonly string[] = Object.values(DEFEND_WORKFLOW_IDS);

const indexDocuments = async (esClient: EsClient, documents: readonly SeedDocument[]) => {
  const bulk = await esClient.bulk({
    refresh: 'wait_for',
    operations: documents.flatMap(({ index, id, document }) => [
      { create: { _index: index, _id: id } },
      document,
    ]),
  });
  expect(bulk.items.filter((item) => item.create?.error)).toStrictEqual([]);
};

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

evaluate.describe(
  'AlertZero journey J2b - Forensics to containment',
  { tag: tags.stateful.classic },
  () => {
    evaluate(
      'incident_contained: analyses the host on a real model and answers what it proposes',
      async ({ journeySpace, esClient, log }) => {
        // Shared by every wait below; see J2B_TIME_BUDGET for the sum.
        const deadline = Date.now() + J2B_TIME_BUDGET.chainDeadlineMs;
        const milestones: Record<string, string> = {};
        const space = await journeySpace({
          prefix: 'eval-j2b',
          featureIds: J2A_FEATURE_IDS,
          indexPatterns: [ALERTS_INDEX_PATTERN],
        });
        const { spaceId } = space;
        await prepareGeneration({ ...space, esClient });
        const seed = j2bSeed();
        const gitSha =
          process.env.BUILDKITE_COMMIT ??
          execSync('git rev-parse HEAD', { cwd: __dirname }).toString().trim();
        const model = realModel({ connectorId: space.connectorId, modelId: space.inferenceId });
        const pricing = resolvePricing(space.inferenceId);
        const recordInput = () => ({
          dir: RUN_RECORD_DIR,
          journey: 'j2b_forensics',
          scenarioId: 'incident_contained',
          incidentId: seed.attackDiscoveryId,
          gitSha,
          modelPins: { ...model.pins, features: J2A_FEATURE_IDS.join(',') },
          milestones,
          pricePerMTokens: pricing.pricePerMTokens,
          quality: { pricing: pricing.record },
        });

        const journeyRun = async ({ keep, guard, recorded }: JourneyTrace) => {
          await createAlertsIndex(esClient, detectionAlertsAlias, spaceId);
          await createAlertsIndex(esClient, attackDiscoveryAlertsAlias, spaceId);
          const investigationId = await createHandedOffInvestigation(space, {
            title: seed.investigationTitle,
            reviewExecutionId: seed.reviewExecutionId,
          });
          await indexDocuments(esClient, [
            ...seed.events,
            ...seed.detectionAlerts(spaceId),
            seed.attackDiscoveryAlert(spaceId),
            seed.knowledgeIndicator({ spaceId, investigationId }),
          ]);
          const catalog = await readCatalog(space);
          const investigation = { ...space, conversationId: investigationId };
          milestones.seeded = new Date().toISOString();

          const attempted = new Set<string>();
          const approved: string[] = [];
          const dismissed: Array<{ id: string; kind: string }> = [];
          const decisionErrors: string[] = [];
          let containmentApprovals = 0;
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
                  const trace = await readChain({
                    ...space,
                    rootExecutionId: worker.executionId,
                    shortReadCounts,
                  });
                  if (!trace) return undefined;
                  keep(trace);
                  try {
                    const decisions = nextDecisions({
                      proposals: (await proposalsOfInvestigation(investigation)) ?? [],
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
          const [analysisRun] = runsOf(followed, FORENSICS_RUN_ANALYSIS_WORKFLOW_ID);
          const analysisExecution =
            analysisRun &&
            (await read('the analysis run', () =>
              readExecutionWithOutput(space, analysisRun.executionId)
            ));
          const proposals = await read('the proposals', () =>
            proposalsOfInvestigation(investigation)
          );
          const conversation = await read('the Investigation', () =>
            readInvestigation(space, investigationId)
          );
          // Only recorded: without the events the record says `unknown`.
          const agentExecutions = await esClient
            .search({
              index: AGENT_EXECUTIONS_INDEX,
              ignore_unavailable: true,
              size: 100,
              query: { term: { space_id: spaceId } },
            })
            .then(({ hits }) => hits.hits.map(({ _source }) => _source))
            .catch((error: unknown) => {
              log.warning(`The agent executions are unreadable: ${String(error)}`);
              return undefined;
            });
          const summaryRuns = await read(SUMMARY_WORKFLOW_ID, () =>
            readSummaryRuns(space, String(milestones.seeded), J2B_TIME_BUDGET.summaryMs)
          );
          const failedDefendRuns: FailedRun[] = [];
          for (const node of failedDefendNodes(followed)) {
            failedDefendRuns.push(await readFailedRun(space, node));
          }

          const quality = j2bQuality({
            analysis: readAnalysis(
              analysisExecution ? readStepOutput(analysisExecution, 'forensic_analysis') : undefined
            ),
            proposals,
            runs: followed.nodes,
            traceComplete: isChainSettled(followed),
            actionsList: actionsListUse(agentExecutions),
            investigationStatus: (conversation?.metadata as { status?: string } | undefined)
              ?.status,
          });
          const floor = followed.nodes.find(
            ({ executionId }) => executionId === followed.rootExecutionId
          );
          const journey = assertJourney(followed, {
            reached: [
              String(floor?.workflowId),
              FORENSICS_RUN_ANALYSIS_WORKFLOW_ID,
              FORENSICS_PROPOSAL_GATE_WORKFLOW_ID,
              FORENSICS_CLOSE_GATE_WORKFLOW_ID,
              PROPOSAL_GATE_WORKFLOW_ID,
              CLOSE_INVESTIGATION_ACTION_WORKFLOW_ID,
            ],
            failedClosed: [...new Set(failedDefendRuns.map(({ workflowId }) => workflowId))],
            // Its category is `investigate`, so no containment proposal can carry it.
            skipped: [DEFEND_WORKFLOW_IDS.memory_dump],
          });
          const problems = [
            ...j2bProblems({
              quality,
              catalog,
              closeActionId: CLOSE_INVESTIGATION_ACTION_WORKFLOW_ID,
              otherHost: [OTHER_HOST, seed.agentIds.other],
              runs: followed.nodes,
              failedDefendRuns,
              approvedProposalIds: approved,
              proposals,
              target: { agentId: seed.agentIds.attack, ...seed.attackProcesses },
            }),
            ...journey.problems,
          ];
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
                ...quality,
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
          await esClient.deleteByQuery({
            index: [...new Set(seed.events.map(({ index }) => index))],
            ignore_unavailable: true,
            refresh: true,
            query: { terms: { 'agent.id': Object.values(seed.agentIds) } },
          });
          await esClient.deleteByQuery({
            index: KI_INDEX,
            ignore_unavailable: true,
            refresh: true,
            query: { term: { 'attributes.space_id': spaceId } },
          });
          // Resolved by name: an index cannot be deleted through its alias.
          const backing = Object.keys(
            await esClient.indices.get({
              index: attackDiscoveryAlertsAlias(spaceId),
              ignore_unavailable: true,
            })
          );
          if (backing.length > 0) {
            await esClient.indices.delete({ index: backing });
          }
        }
      }
    );
  }
);
