/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { EsClient } from '@kbn/scout';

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
