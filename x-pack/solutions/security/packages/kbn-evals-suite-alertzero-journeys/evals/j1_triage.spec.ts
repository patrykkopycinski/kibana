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
  decide,
  isChainSettled,
  j1AlertDocuments,
  J1_WORKFLOWS,
  newRuleId,
  poll,
  proposalsFor,
  readChain,
  realModel,
  runsOf,
  seedIncident,
  withWorker,
  writeRunRecord,
  type AlertState,
  type ChainTrace,
  type IncidentProposal,
} from '@kbn/alertzero-journey-harness';
import {
  ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID,
  SYSTEM_SECURITY_WORKER_FLOOR_ALERT_TRIAGE_ID,
} from '@kbn/alertzero-common';
import type { EsClient } from '@kbn/scout';
import { evaluate, tags } from '../src/evaluate';
import { j1Quality } from '../src/j1_quality';

const WORKER_ID = SYSTEM_SECURITY_WORKER_FLOOR_ALERT_TRIAGE_ID;
const FIRST_EXECUTION_TIMEOUT_MS = 90_000;
/** A real model is slower than the scripted one, and this also covers the decision. */
const CHAIN_TIMEOUT_MS = 15 * 60_000;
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
        const seeded = await seedIncident({
          esClient,
          spaceId,
          alerts: j1AlertDocuments(spaceId, newRuleId()),
          labels: { outcome: 'fp-and-tp' },
        });
        milestones.seeded = new Date().toISOString();

        const approved: IncidentProposal[] = [];
        const followed = await withWorker(
          { ...space, workerId: WORKER_ID, timeoutMs: FIRST_EXECUTION_TIMEOUT_MS },
          async (worker) => {
            const deadline = Date.now() + CHAIN_TIMEOUT_MS;
            // Approves each proposal as it shows up, as an analyst would, until every run ended.
            // The model decides whether there is one. At the deadline the open trace is returned,
            // so the run record is written and the verdict names the runs still open.
            return poll(
              `the chain of ${worker.executionId} to be readable`,
              async () => {
                const trace = await readChain({ ...space, rootExecutionId: worker.executionId });
                if (!trace) {
                  return undefined;
                }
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
          }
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
        const model = realModel({ connectorId: space.connectorId, modelId: space.inferenceId });

        // Written before any assertion, so a failed journey still leaves its record.
        const { file } = await writeRunRecord(trace, journey, {
          dir: RUN_RECORD_DIR,
          journey: 'j1_triage',
          scenarioId: 'fp_approved_closed',
          incidentId: seeded.incidentId,
          gitSha:
            process.env.BUILDKITE_COMMIT ??
            execSync('git rev-parse HEAD', { cwd: __dirname }).toString().trim(),
          modelPins: { ...model.pins, feature: ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID },
          milestones,
          quality: {
            workflow_statuses: statusesOf(trace),
            proposals: approved,
            ...j1Quality(await readAlertStates(esClient, spaceId, seeded.alertIds)),
          },
        });
        log.info(`Run record: ${file}`);

        expect(journey.problems, JSON.stringify(statusesOf(trace))).toStrictEqual([]);
        expect(trace.nodes.filter(({ status }) => status === 'failed')).toStrictEqual([]);
        for (const closeRun of runsOf(trace, J1_WORKFLOWS.closeFp)) {
          const parent = trace.nodes.find(
            ({ executionId }) => executionId === closeRun.parentExecutionId
          );
          expect(parent?.workflowId).toBe(J1_WORKFLOWS.resolve);
        }
      }
    );
  }
);
