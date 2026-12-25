/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { execSync } from 'child_process';
import { randomUUID } from 'crypto';
import os from 'os';
import path from 'path';
import { expect } from '@playwright/test';
import {
  ALERTS_INDEX_PATTERN,
  assertJourney,
  decide,
  isChainSettled,
  J1_WORKFLOWS,
  poll,
  proposalsFor,
  readChain,
  readExecution,
  realModel,
  runsOf,
  seedIncident,
  SUMMARY_WORKFLOW_ID,
  withWorker,
  writeRunRecord,
  checkCompleteness,
  readLaterTicks,
  isComplete,
  type AlertState,
  type ChainTrace,
  type IncidentProposal,
  type SpaceArgs,
} from '@kbn/alertzero-journey-harness';
import {
  ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID,
  SYSTEM_SECURITY_WORKER_FLOOR_ALERT_TRIAGE_ID,
} from '@kbn/alertzero-common';
import type { EsClient } from '@kbn/scout';
import { evaluate, tags } from '../src/evaluate';
import { recordingFailedRun } from '../src/failed_run_record';
import { j1Quality } from '../src/j1_quality';
import { l4AlertDocuments } from '../src/l4_seed';
import { resolvePricing } from '../src/pricing';
import { readSummaryRuns, type SummaryRun } from '../src/summary_runs';
import { addSummaryUsage, addTokenUsage, HUNT_USAGE } from '../src/token_usage';
import {
  closeHalfOf,
  collectVerdicts,
  confidenceFloorOf,
  notExercisedMessage,
  type RunContext,
} from '../src/close_half';

const WORKER_ID = SYSTEM_SECURITY_WORKER_FLOOR_ALERT_TRIAGE_ID;
const FIRST_EXECUTION_TIMEOUT_MS = 90_000;
/** A real model is slower than the scripted one, and this also covers the decision. */
const CHAIN_TIMEOUT_MS = 15 * 60_000;
const SUMMARY_TIMEOUT_MS = 3 * 60_000;
const RUN_RECORD_DIR =
  process.env.ALERTZERO_JOURNEY_RUN_RECORD_DIR ?? path.join(os.tmpdir(), 'az-journeys');

const readAlertStates = async (
  esClient: EsClient,
  spaceId: string,
  ids: readonly string[]
): Promise<AlertState[]> => {
  const response = await esClient.search<Record<string, unknown>>({
    index: `.alerts-security.alerts-${spaceId}`,
    size: ids.length,
    query: { ids: { values: [...ids] } },
  });
  const byId = new Map(response.hits.hits.map(({ _id, _source }) => [_id, _source]));
  return ids.map((id) => {
    const source = byId.get(id);
    const reason = source?.['kibana.alert.workflow_reason'];
    return {
      status: String(source?.['kibana.alert.workflow_status']),
      reason: reason ? String(reason) : undefined,
      tags: (source?.['kibana.alert.workflow_tags'] as string[] | undefined) ?? [],
    };
  });
};

const CLOSE_HALF_WORKFLOWS = [
  J1_WORKFLOWS.review,
  J1_WORKFLOWS.proposal,
  J1_WORKFLOWS.resolve,
  J1_WORKFLOWS.closeFp,
];

/** Reads each run of a workflow; a run that cannot be read is reported, not thrown. */
const readRuns = async (
  space: SpaceArgs,
  trace: ChainTrace,
  workflowId: string,
  errors: string[]
): Promise<RunContext[]> => {
  const runs: RunContext[] = [];
  for (const { executionId } of runsOf(trace, workflowId)) {
    try {
      runs.push(
        await poll(
          `execution ${executionId} to be readable`,
          () => readExecution({ ...space, executionId }),
          { timeoutMs: 30_000 }
        )
      );
    } catch (error) {
      errors.push(`${workflowId} ${executionId}: ${String(error)}`);
    }
  }
  return runs;
};

const statusesOf = (trace: ChainTrace): Record<string, string[]> =>
  Object.fromEntries(
    trace.nodes.map(({ workflowId }) => [
      workflowId,
      runsOf(trace, workflowId).map(({ status }) => status),
    ])
  );

evaluate.describe(
  'AlertZero journey J1 - alert triage to close',
  { tag: tags.stateful.classic },
  () => {
    evaluate(
      'fp_approved_closed: runs the chain on a real model and approves what it proposes',
      async ({ journeySpace, esClient, log }) => {
        const milestones: Record<string, string> = {};
        const space = await journeySpace({
          prefix: 'eval-j1',
          featureIds: [ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID],
          indexPatterns: [ALERTS_INDEX_PATTERN],
        });
        const { spaceId } = space;
        let incidentId = 'not_seeded';
        const gitSha =
          process.env.BUILDKITE_COMMIT ??
          execSync('git rev-parse HEAD', { cwd: __dirname }).toString().trim();
        const model = realModel({ connectorId: space.connectorId, modelId: space.inferenceId });
        const pricing = resolvePricing(space.inferenceId);
        const recordInput = () => ({
          dir: RUN_RECORD_DIR,
          journey: 'j1_triage',
          scenarioId: 'fp_approved_closed',
          incidentId,
          gitSha,
          modelPins: { ...model.pins, feature: ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID },
          milestones,
          pricePerMTokens: pricing.pricePerMTokens,
          quality: { pricing: pricing.record },
        });
        const failedRun = {
          input: recordInput,
          rootWorkflowId: WORKER_ID,
          completeness: (nodes: ChainTrace['nodes']) => checkCompleteness(space, nodes),
          log,
        };

        await recordingFailedRun(failedRun, async ({ keep, guard, recorded }) => {
          const seeded = await seedIncident({
            esClient,
            spaceId,
            alerts: l4AlertDocuments(spaceId, randomUUID()),
            labels: { outcome: 'fp-and-tp' },
          });
          incidentId = seeded.incidentId;
          milestones.seeded = new Date().toISOString();

          const approved: IncidentProposal[] = [];
          const followed = await withWorker(
            { ...space, workerId: WORKER_ID, timeoutMs: FIRST_EXECUTION_TIMEOUT_MS },
            guard(async (worker: { executionId: string }) => {
              const deadline = Date.now() + CHAIN_TIMEOUT_MS;
              // Approves each proposal as it shows up, as an analyst would, until every run ended.
              // The model decides whether there is one. At the deadline the open trace is returned,
              // so the run record is written and the verdict names the runs still open.
              const shortReadCounts = new Map<string, number>();
              return poll(
                `the chain of ${worker.executionId} to be readable`,
                async () => {
                  const trace = await readChain({
                    ...space,
                    rootExecutionId: worker.executionId,
                    shortReadCounts,
                  });
                  if (!trace) {
                    return undefined;
                  }
                  keep(trace);
                  if (runsOf(trace, J1_WORKFLOWS.review).length > 0) {
                    const proposals = await proposalsFor({
                      esClient,
                      spaceId,
                      incidentId: seeded.incidentId,
                    });
                    for (const proposal of proposals) {
                      if (!approved.some(({ proposalId }) => proposalId === proposal.proposalId)) {
                        await decide({
                          ...space,
                          proposalId: proposal.proposalId,
                          action: 'approve',
                        });
                        approved.push(proposal);
                        milestones.decided = new Date().toISOString();
                      }
                    }
                  }
                  return isChainSettled(trace) || Date.now() > deadline ? trace : undefined;
                },
                { timeoutMs: CHAIN_TIMEOUT_MS + FIRST_EXECUTION_TIMEOUT_MS }
              );
            })
          );
          milestones.chain_settled = new Date().toISOString();

          // The worker installs its workflow per space, so the root run is named `<worker>-<space>`.
          const trace: ChainTrace = {
            ...followed,
            nodes: followed.nodes.map((node) =>
              node.executionId === followed.rootExecutionId
                ? { ...node, workflowId: WORKER_ID }
                : node
            ),
          };
          const journey = assertJourney(trace, { reached: Object.values(J1_WORKFLOWS) });

          const readErrors: string[] = [];
          const analysisRuns = await readRuns(space, trace, J1_WORKFLOWS.analysis, readErrors);
          const verdicts = collectVerdicts(seeded.alertIds, analysisRuns);
          const confidenceFloor = confidenceFloorOf(
            await readRuns(space, trace, J1_WORKFLOWS.batch, readErrors)
          );
          const closeHalf = closeHalfOf({
            verdicts,
            confidenceFloor,
            analysisRunUnread: analysisRuns.length < runsOf(trace, J1_WORKFLOWS.analysis).length,
            closeHalfCompleted: CLOSE_HALF_WORKFLOWS.every((workflowId) =>
              runsOf(trace, workflowId).some(({ status }) => status === 'completed')
            ),
          });

          const hunt = await addTokenUsage({
            source: HUNT_USAGE,
            esClient,
            trace,
            spaceId,
            since: milestones.seeded,
            model: space.inferenceId,
          });

          // A review puts a proposal on an Investigation, which starts its summary.
          let summaryRuns: SummaryRun[] | undefined = [];
          if (runsOf(trace, J1_WORKFLOWS.review).length > 0) {
            try {
              summaryRuns = await readSummaryRuns(space, milestones.seeded, SUMMARY_TIMEOUT_MS);
            } catch (error) {
              summaryRuns = undefined;
              log.warning(`${SUMMARY_WORKFLOW_ID}: ${String(error)}`);
            }
          }
          const summary = await addSummaryUsage({
            esClient,
            runs: summaryRuns,
            spaceId,
            since: milestones.seeded,
            model: space.inferenceId,
            price: pricing.pricePerMTokens,
          });

          // Written before any assertion, so a failed journey still leaves its record.
          // The summary runs cost money too, so the record holds them; the verdict does not.
          const unfinishedTicks: string[] = [];
          const ticks = await readLaterTicks(space, hunt.trace, {
            timeoutMs: SUMMARY_TIMEOUT_MS,
            onUnfinished: (message) => unfinishedTicks.push(message),
          }).catch((error: unknown) => {
            // The completeness check below then names the runs as missing.
            log.warning(`The later ticks of the worker are unreadable: ${String(error)}`);
            return [];
          });
          const recordTrace = {
            ...hunt.trace,
            nodes: [...hunt.trace.nodes, ...ticks, ...summary.nodes],
          };
          const checked = await checkCompleteness(space, recordTrace.nodes);
          const completeness =
            unfinishedTicks.length > 0
              ? { ...checked, read_error: unfinishedTicks.join('; ') }
              : checked;
          const { file } = await writeRunRecord(recordTrace, journey, {
            ...recordInput(),
            completeness,
            sharedUsage: summary.sharedUsage,
            partialTrace: summary.partialTrace,
            quality: {
              pricing: pricing.record,
              hunt_usage: hunt.record,
              summary_usage: summary.record,
              summary_runs: summaryRuns?.map(({ status }) => status) ?? 'unreadable',
              workflow_statuses: statusesOf(trace),
              proposals: approved,
              verdicts: verdicts ?? 'unreadable',
              confidence_floor: confidenceFloor ?? 'unreadable',
              verdict_read_errors: readErrors,
              close_half: closeHalf,
              ...j1Quality(await readAlertStates(esClient, spaceId, seeded.alertIds)),
            },
          });
          recorded();
          log.info(`Run record: ${file}`);

          expect(isComplete(completeness), JSON.stringify(completeness)).toBe(true);
          // A failed run first: an analysis that failed also leaves nothing to close.
          expect(trace.nodes.filter(({ status }) => status === 'failed')).toStrictEqual([]);
          if (closeHalf === 'not_exercised' && verdicts && confidenceFloor !== undefined) {
            throw new Error(notExercisedMessage(verdicts, confidenceFloor));
          }
          expect(journey.problems, JSON.stringify(statusesOf(trace))).toStrictEqual([]);
          for (const closeRun of runsOf(trace, J1_WORKFLOWS.closeFp)) {
            const parent = trace.nodes.find(
              ({ executionId }) => executionId === closeRun.parentExecutionId
            );
            expect(parent?.workflowId).toBe(J1_WORKFLOWS.resolve);
          }
        });
      }
    );
  }
);
