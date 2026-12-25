/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { expect } from '@kbn/scout-security/api';
import type { EsClient } from '@kbn/scout-security';
import type { AlertState } from '@kbn/alertzero-journey-harness';

// The J1 seed data lives in the harness, so the eval suite seeds the same alerts.
export {
  J1_WORKFLOWS,
  ALERTS_INDEX_PATTERN,
  J1_ALERT_COUNT,
  j1AlertDocuments,
  newRuleId,
  classificationReply,
  type AlertState,
} from '@kbn/alertzero-journey-harness';

/** Reads the alerts by id, in the order given. */
export const readAlertStates = async ({
  esClient,
  spaceId,
  ids,
}: {
  esClient: EsClient;
  spaceId: string;
  ids: readonly string[];
}): Promise<AlertState[]> => {
  const response = await esClient.search<Record<string, unknown>>({
    index: `.alerts-security.alerts-${spaceId}`,
    size: ids.length,
    query: { ids: { values: [...ids] } },
  });
  expect(response.hits.hits).toHaveLength(ids.length);
  const byId = new Map(response.hits.hits.map(({ _id, _source }) => [_id, _source]));
  return ids.map((id) => {
    const source = byId.get(id);
    return {
      status: String(source?.['kibana.alert.workflow_status']),
      reason: source?.['kibana.alert.workflow_reason']
        ? String(source['kibana.alert.workflow_reason'])
        : undefined,
      tags: (source?.['kibana.alert.workflow_tags'] as string[] | undefined) ?? [],
    };
  });
};
