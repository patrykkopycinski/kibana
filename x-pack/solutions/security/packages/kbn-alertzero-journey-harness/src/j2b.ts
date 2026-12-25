/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { EsClient } from '@kbn/scout-security';
import { expectStatus, poll, type SpaceArgs } from './api';
import { spaceUrl } from './url';

export const FORENSICS_RUN_ANALYSIS_WORKFLOW_ID = 'system-security-forensics-run-endpoint-analysis';
export const FORENSICS_PROPOSAL_GATE_WORKFLOW_ID = 'system-security-forensics-proposal-gate';
export const FORENSICS_CLOSE_GATE_WORKFLOW_ID =
  'system-security-forensics-close-investigation-gate';
export const CLOSE_INVESTIGATION_ACTION_WORKFLOW_ID =
  'system-alertzero-action-close-attack-discovery-investigation';

const ALERTS_INDEX_TEMPLATE_TIMEOUT_MS = 90_000;

/**
 * Creates a space's security alerts index as the alerting framework does on its first alert: a
 * backing index behind the space alias, mapped from the template Kibana installs at start. Writing
 * to the bare alias name would auto-create an index that maps `host.name` as text, which the
 * forensics worker's host aggregation is refused on.
 */
export const createAlertsIndex = async (
  esClient: EsClient,
  aliasOfSpace: (spaceId: string) => string,
  spaceId: string
): Promise<void> => {
  const internalName = (id: string) => `.internal${aliasOfSpace(id)}-000001`;
  const template = await poll(
    `the index template of ${aliasOfSpace(spaceId)}`,
    async () => {
      const simulated = await esClient.indices.simulateIndexTemplate({
        name: internalName('default'),
      });
      return simulated.template.mappings?.properties?.kibana ? simulated.template : undefined;
    },
    { timeoutMs: ALERTS_INDEX_TEMPLATE_TIMEOUT_MS }
  );
  await esClient.indices.create({
    index: internalName(spaceId),
    aliases: { [aliasOfSpace(spaceId)]: { is_write_index: true, is_hidden: true } },
    settings: { hidden: true, mapping: template.settings?.index?.mapping },
    mappings: template.mappings,
  });
};

/** An open Investigation as the review that handed off to Forensics Watch left it. */
export const createHandedOffInvestigation = async (
  space: SpaceArgs,
  { title, reviewExecutionId }: { title: string; reviewExecutionId: string }
): Promise<string> => {
  const created = await space.apiClient.post<{ id: string }>(
    spaceUrl('api/agent_builder/conversations', space.spaceId),
    {
      headers: { ...space.headers, 'kbn-xsrf': 'true', 'elastic-api-version': '2023-10-31' },
      responseType: 'json',
      body: {
        title,
        template_id: 'investigation',
        access_control: { access_mode: 'public' },
        metadata: { status: 'open' },
      },
    }
  );
  expectStatus('Create the Investigation', created);
  const { id } = created.body;
  const handedOff = await space.apiClient.patch(
    spaceUrl(`internal/agent_builder/conversations/${id}/metadata`, space.spaceId),
    {
      headers: { ...space.headers, 'kbn-xsrf': 'true', 'x-elastic-internal-origin': 'kibana' },
      responseType: 'json',
      body: {
        metadata: {
          status: 'open',
          verdict: 'Handed off to Forensics Watch',
          workflow_execution_ids: [reviewExecutionId],
        },
      },
    }
  );
  expectStatus('Hand off the Investigation', handedOff);
  return id;
};
