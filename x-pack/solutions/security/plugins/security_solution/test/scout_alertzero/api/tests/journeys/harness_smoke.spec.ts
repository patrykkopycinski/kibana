/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { readFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { expect } from '@kbn/scout-security/api';
import {
  assertJourney,
  descendantsOfRoot,
  followChain,
  incidentTag,
  isTerminalRunStatus,
  pinModelToConnector,
  readChain,
  readServiceAccount,
  readWorker,
  seedIncident,
  withWorker,
  writeRunRecord,
} from '@kbn/alertzero-journey-harness';
import { SYSTEM_SECURITY_WORKER_FORENSICS_ENDPOINT_ANALYSIS_ID } from '@kbn/alertzero-common';
import {
  apiTest,
  deleteSpaceAlertsIndex,
  enableAlertZeroInSpace,
  getPlaywrightTagsFor,
  runCleanupSteps,
  withHuntHeaders,
} from '../../fixtures';

const WORKER_ID = SYSTEM_SECURITY_WORKER_FORENSICS_ENDPOINT_ANALYSIS_ID;
const TEST_TIMEOUT_MS = 240_000;
/**
 * The wait for the worker's first run. Its schedule is a fixed `every: "1m"`, so the first run
 * can start a little over a minute after the PATCH; a 60s wait would flake on that.
 */
const FIRST_EXECUTION_LIMIT_MS = 120_000;

/**
 * The harness end to end on the real routes: seed an incident, start a worker through its route,
 * follow the worker's first run and what it started, assert it completed, and write the run record.
 *
 * The forensics worker is a dispatcher: a run searches the space for pending endpoint-analysis
 * indicators and starts the analysis child for each. With none seeded it starts nothing, so this
 * proves the harness path, not an analysis: the journeys that seed indicators do that.
 */
apiTest.describe(
  'Journey harness - smoke',
  { tag: [...getPlaywrightTagsFor('stateful', 'classic', 'local')] },
  () => {
    let adminHeaders: Record<string, string>;

    apiTest.beforeAll(async ({ samlAuth }) => {
      const { cookieHeader } = await samlAuth.asInteractiveUser('admin');
      adminHeaders = withHuntHeaders(cookieHeader);
    });

    apiTest(
      'seeds an incident, starts a worker, follows its first run and writes the run record',
      async ({ apiClient, apiServices, esClient }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const spaceId = `scout-journey-smoke-${Date.now()}`;
        const space = { apiClient, headers: adminHeaders, spaceId };
        const milestones: Record<string, string> = {};

        try {
          await apiServices.spaces.create({ id: spaceId, name: spaceId });
          await enableAlertZeroInSpace(space);
          // A worker enables only with a model in the space; the dispatch step calls none.
          await pinModelToConnector(space);

          const incident = await seedIncident({
            ...space,
            esClient,
            alerts: [{ '@timestamp': new Date().toISOString() }],
            labels: { outcome: 'smoke' },
          });
          milestones.seeded = new Date().toISOString();
          expect(incident.alertIds).toHaveLength(1);
          expect(incidentTag(incident.incidentId)).toBe(`az:incident:${incident.incidentId}`);

          const { trace, verdict, started, startedAsync } = await withWorker(
            { ...space, workerId: WORKER_ID, timeoutMs: FIRST_EXECUTION_LIMIT_MS },
            async (worker) => {
              expect(worker.firstExecutionMs).toBeLessThanOrEqual(FIRST_EXECUTION_LIMIT_MS);
              milestones.worker_started = new Date().toISOString();
              const chain = await followChain({
                ...space,
                rootExecutionId: worker.executionId,
                timeoutMs: 60_000,
              });
              milestones.chain_settled = new Date().toISOString();
              const journey = assertJourney(chain, { reached: [worker.workflowId] });
              // What the first run fanned out with; the teardown waits for them before it returns.
              const fanout = chain.nodes.filter(
                ({ parentExecutionId, invocation }) =>
                  parentExecutionId === worker.executionId && invocation === 'async'
              );
              return { trace: chain, verdict: journey, started: worker, startedAsync: fanout };
            }
          );

          expect(trace.rootExecutionId).toBe(started.executionId);
          expect(trace.nodes.map(({ executionId }) => executionId)).toContain(started.executionId);
          // The trace holds the root and its descendants only: a run the worker's own schedule
          // started meanwhile is another root and would fail this.
          expect(descendantsOfRoot(trace)).toStrictEqual(trace.nodes);
          expect(verdict).toMatchObject({
            passed: true,
            workflows: { [started.workflowId]: 'reached' },
          });

          // The async children the first run started (none, on a space with no indicator to
          // analyse; the count goes to the milestones) are in the trace, and each had ended before
          // the teardown cut the account.
          const afterTeardown = await readChain({
            ...space,
            rootExecutionId: started.executionId,
          });
          expect(afterTeardown).toBeDefined();
          milestones.async_children_started = String(startedAsync.length);
          for (const child of startedAsync) {
            const node = afterTeardown?.nodes.find(
              ({ executionId }) => executionId === child.executionId
            );
            expect(
              node,
              `async child ${child.executionId} is in the trace after teardown`
            ).toBeDefined();
            expect(
              node && isTerminalRunStatus(node.status),
              `async child ${child.executionId} is terminal before teardown (${node?.status})`
            ).toBe(true);
          }

          // Teardown left the worker disabled and deleted the service account it was enabled with.
          const after = await readWorker({ ...space, workerId: WORKER_ID });
          expect(after.enabled).toBe(false);
          expect(
            await readServiceAccount({
              apiClient,
              headers: adminHeaders,
              serviceAccountId: started.serviceAccountId,
            })
          ).toBeUndefined();

          const { record, file } = await writeRunRecord(trace, verdict, {
            dir: path.join(os.tmpdir(), 'az-journey-smoke'),
            journey: 'harness_smoke',
            scenarioId: 'worker_first_run',
            incidentId: incident.incidentId,
            gitSha: process.env.BUILDKITE_COMMIT ?? 'local',
            // The worker needs a model in the space to enable; this run calls none.
            modelPins: { model: 'pinned-not-called' },
            milestones,
          });
          const written = JSON.parse(await readFile(file, 'utf8'));
          expect(written.run_id).toBe(record.run_id);
          expect(written.segments.length).toBeGreaterThan(0);
        } finally {
          await runCleanupSteps([
            { name: 'alerts index', run: () => deleteSpaceAlertsIndex(esClient, spaceId) },
            { name: 'space', run: () => apiServices.spaces.delete(spaceId) },
          ]);
        }
      }
    );
  }
);
