/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { gapEventsIndex, gapIndicatorId, writeCoverageGap } from '@kbn/alertzero-journey-harness';
import type { EsClient } from '@kbn/scout-security';

export {
  ELSER_DOWNLOAD_TIMEOUT_MS,
  enableContextEngineInSpace,
  gapEventsIndex,
  gapIndicatorId,
} from '@kbn/alertzero-journey-harness';

export const GAP_PROCESS_NAME = 'ncat';
const GAP_EVENT_COUNT = 2;

/** Writes a pending coverage gap for the space, as Hunt Watch does, and the events behind it. */
export const seedCoverageGap = async ({
  esClient,
  spaceId,
  name,
}: {
  esClient: EsClient;
  spaceId: string;
  name: string;
}): Promise<{ indicatorId: string; eventsIndex: string }> => {
  const indicatorId = gapIndicatorId(name);
  const eventsIndex = gapEventsIndex(name);

  const eventsBulk = await esClient.bulk({
    index: eventsIndex,
    refresh: 'wait_for',
    operations: Array.from({ length: GAP_EVENT_COUNT }, (_, i) => [
      { create: {} },
      {
        '@timestamp': new Date(Date.now() - (i + 1) * 60_000).toISOString(),
        'event.kind': 'event',
        'event.category': ['process'],
        'event.type': ['start'],
        'host.name': `db-${i}`,
        'user.name': `svc_${i}`,
        'process.name': GAP_PROCESS_NAME,
      },
    ]).flat(),
  });
  if (eventsBulk.errors) {
    const failed = eventsBulk.items.filter((item) => item.create?.error).slice(0, 3);
    throw new Error(`Seeding the gap events failed: ${JSON.stringify(failed)}`);
  }

  await writeCoverageGap({
    esClient,
    spaceId,
    indicatorId,
    title: `No rule detects ${GAP_PROCESS_NAME} reverse shells`,
    description: `Scout rule coverage review gap ${name}.`,
    content: `Hunt found ${GAP_PROCESS_NAME} opening outbound shells on database hosts. No rule alerts on it.`,
    technique: 'T1059',
  });
  return { indicatorId, eventsIndex };
};
