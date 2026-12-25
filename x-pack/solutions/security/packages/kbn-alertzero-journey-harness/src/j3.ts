/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { EsClient } from '@kbn/scout';
import { poll, type SpaceArgs } from './api';
import { isTerminalRunStatus, type ChainNode } from './chain';
import { listWorkflowRuns } from './space_runs';

// A copy: importing `@kbn/workflows/managed` loads YAML, which Scout's Playwright cannot parse.
const THREAT_INTEL_ATTRIBUTE_ALERTS_WORKFLOW_ID = 'system-security-threat-intel-attribute-alerts';

/** Where the hunt reads its threat reports. */
export const HUNT_REPORTS_INDEX = '.kibana-threat-reports';

/** Documentation-range address the malicious report of the J3 journeys names. */
export const HUNT_IOC_IP = '203.0.113.77';

/** Removes a J3 journey's report and its telemetry data stream. */
export const cleanUpHunt = async ({
  esClient,
  seed: { reportId, dataStream },
}: {
  esClient: EsClient;
  seed: { reportId: string; dataStream: string };
}): Promise<void> => {
  await esClient.deleteByQuery({
    index: HUNT_REPORTS_INDEX,
    ignore_unavailable: true,
    query: { ids: { values: [reportId] } },
    refresh: true,
    conflicts: 'proceed',
  });
  await esClient.indices.deleteDataStream({ name: dataStream }, { ignore: [404] });
};

/**
 * The runs of the alert attribution workflow that turning the hunt worker on installs and schedules
 * in the space: neither a child of the worker nor a later tick. Its definition has no model step.
 */
export const readHuntSupplyRuns = async (
  space: SpaceArgs,
  { timeoutMs }: { timeoutMs: number }
): Promise<ChainNode[]> => {
  const workflowId = `${THREAT_INTEL_ATTRIBUTE_ALERTS_WORKFLOW_ID}-${space.spaceId}`;
  const runs = await poll(
    `${workflowId} to end`,
    async () => {
      const listed = await listWorkflowRuns(space, workflowId);
      return listed.every(({ status }) => isTerminalRunStatus(status)) ? listed : undefined;
    },
    { timeoutMs }
  );
  return runs.map(({ id, status, startedAt }) => ({
    executionId: id,
    workflowId,
    status,
    startedAt,
    noModelCall: 'the alert attribution workflow has no model step',
  }));
};
