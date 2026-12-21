/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { mkdirSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { expect } from '@kbn/scout-security/api';
import {
  JOURNEY_SCHEDULE_INTERVAL,
  pinModelToConnector,
  readWorker,
  withWorker,
  WORKER_SCHEDULE,
  type WorkerId,
  type WorkerPrerequisites,
} from '@kbn/alertzero-journey-harness';
import { SYSTEM_SECURITY_WORKER_IDS } from '@kbn/alertzero-common';
import {
  apiTest,
  deleteSpaceAlertsIndex,
  enableAlertZeroInSpace,
  getPlaywrightTagsFor,
  runCleanupSteps,
  setupHuntPrerequisites,
  withHuntHeaders,
} from '../../fixtures';

const TEST_TIMEOUT_MS = 240_000;
const START_TIMEOUT_MS = 120_000;
const HUNT_WORKER_ID = 'system-security-hunt-continuous-threat-hunt';

/**
 * Starts each system worker through the worker route and records, for the package README, whether
 * its PATCH took `scheduleInterval` and how long its first execution took to start.
 *
 * A worker refuses to enable while the space has no model (`noModel`), so each test first pins a
 * connector that is never called. Hunt's own setup does that with its service account.
 */
apiTest.describe(
  'Journey harness - worker start probe',
  { tag: [...getPlaywrightTagsFor('stateful', 'classic', 'local')] },
  () => {
    let adminHeaders: Record<string, string>;

    apiTest.beforeAll(async ({ samlAuth }) => {
      const { cookieHeader } = await samlAuth.asInteractiveUser('admin');
      adminHeaders = withHuntHeaders(cookieHeader);
    });

    for (const workerId of SYSTEM_SECURITY_WORKER_IDS) {
      apiTest(
        `starts ${workerId} through the worker route`,
        async ({ apiClient, apiServices, esClient }) => {
          apiTest.setTimeout(TEST_TIMEOUT_MS);
          const spaceId = `scout-worker-probe-${workerId.split('-').at(-1)}-${Date.now()}`;
          const space = { apiClient, headers: adminHeaders, spaceId };
          const prerequisites: Record<string, () => Promise<WorkerPrerequisites>> = {
            [HUNT_WORKER_ID]: () =>
              setupHuntPrerequisites({ apiClient, headers: adminHeaders, spaceId }),
          };
          const prerequisiteNotes: Record<string, string> = {
            [HUNT_WORKER_ID]: 'setupHuntPrerequisites',
          };

          try {
            await apiServices.spaces.create({ id: spaceId, name: spaceId });
            await enableAlertZeroInSpace(space);
            if (!prerequisites[workerId]) {
              await pinModelToConnector(space);
            }

            // Hunt needs its prerequisites to start; the others start once a model is pinned.
            const started = await withWorker(
              {
                ...space,
                workerId: workerId as WorkerId,
                prerequisites: prerequisites[workerId],
                timeoutMs: START_TIMEOUT_MS,
              },
              async (first) => first
            );
            // The probe records how long the first run took; the wait above bounds it.
            expect(started.firstExecutionMs).toBeLessThanOrEqual(START_TIMEOUT_MS);

            const after = await readWorker({ ...space, workerId: workerId as WorkerId });
            expect(after.enabled).toBe(false);
            // WORKER_SCHEDULE decides whether the PATCH sent the journey interval: a worker that
            // takes it stores it, and one that does not keeps its own schedule.
            const acceptsInterval = WORKER_SCHEDULE[workerId as WorkerId].scheduleInterval;
            expect(after.settings.scheduleInterval === JOURNEY_SCHEDULE_INTERVAL).toBe(
              acceptsInterval
            );

            const row = {
              workerId,
              scheduleInterval: acceptsInterval,
              firstExecutionMs: started.firstExecutionMs,
              model: prerequisiteNotes[workerId] ?? 'pinModelToConnector',
            };
            const dir = path.join(os.tmpdir(), 'az-journey-probe');
            mkdirSync(dir, { recursive: true });
            writeFileSync(path.join(dir, `${workerId}.json`), JSON.stringify(row, null, 2), {
              flag: 'w',
            });
          } finally {
            await runCleanupSteps([
              { name: 'alerts index', run: () => deleteSpaceAlertsIndex(esClient, spaceId) },
              { name: 'space', run: () => apiServices.spaces.delete(spaceId) },
            ]);
          }
        }
      );
    }
  }
);
