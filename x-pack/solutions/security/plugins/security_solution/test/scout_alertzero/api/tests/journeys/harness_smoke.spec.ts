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
  followChain,
  incidentTag,
  pinModelToConnector,
  PUBLIC_API_HEADERS,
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
  runWorkflow,
  withHuntHeaders,
} from '../../fixtures';

const WORKER_ID = SYSTEM_SECURITY_WORKER_FORENSICS_ENDPOINT_ANALYSIS_ID;
const JOURNAL_NOTE_WORKFLOW_ID = 'system-security-journal-note';
const TEST_TIMEOUT_MS = 180_000;
const FIRST_EXECUTION_LIMIT_MS = 60_000;

/**
 * The harness end to end on the real routes: seed an incident, start a worker through its route,
 * run a `journal_note` under it, follow the chain, and write the run record.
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
      'seeds an incident, starts a worker, follows a journal note and writes the run record',
      async ({ apiClient, apiServices, esClient }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const spaceId = `scout-journey-smoke-${Date.now()}`;
        const space = { apiClient, headers: adminHeaders, spaceId };
        const milestones: Record<string, string> = {};

        try {
          await apiServices.spaces.create({ id: spaceId, name: spaceId });
          await enableAlertZeroInSpace(space);
          // Forensics enables only with a model in the space; its journal_note step calls none.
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

          const { trace, started } = await withWorker(
            { ...space, workerId: WORKER_ID },
            async (worker) => {
              // Fixed 1-minute schedule: the first execution follows the PATCH within a minute.
              expect(worker.firstExecutionMs).toBeLessThanOrEqual(FIRST_EXECUTION_LIMIT_MS);
              milestones.worker_started = new Date().toISOString();
              // The workflow run route is public: it refuses the internal v1 version.
              const noteExecutionId = await runWorkflow(
                apiClient,
                { ...adminHeaders, ...PUBLIC_API_HEADERS },
                JOURNAL_NOTE_WORKFLOW_ID,
                { conversation_id: `smoke-${incident.incidentId}`, message: 'journey smoke note' },
                spaceId
              );
              const chain = await followChain({
                ...space,
                rootExecutionId: noteExecutionId,
                timeoutMs: 60_000,
              });
              milestones.chain_settled = new Date().toISOString();
              return { trace: chain, started: worker };
            }
          );

          expect(trace.rootExecutionId).not.toBe(started.executionId);
          const verdict = assertJourney(trace, { reached: [JOURNAL_NOTE_WORKFLOW_ID] });
          expect(verdict.passed).toBe(true);

          // Teardown left the worker disabled.
          const after = await readWorker({ ...space, workerId: WORKER_ID });
          expect(after.enabled).toBe(false);

          const { record, file } = await writeRunRecord(trace, verdict, {
            dir: path.join(os.tmpdir(), 'az-journey-smoke'),
            journey: 'harness_smoke',
            scenarioId: 'journal_note',
            incidentId: incident.incidentId,
            gitSha: process.env.BUILDKITE_COMMIT ?? 'local',
            // The worker needs a model in the space to enable; the journal note step calls none.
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
