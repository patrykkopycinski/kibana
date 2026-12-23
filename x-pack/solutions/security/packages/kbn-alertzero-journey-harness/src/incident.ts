/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { randomUUID } from 'crypto';
import type { MappingObjectProperty } from '@elastic/elasticsearch/lib/api/types';
import type { EsClient } from '@kbn/scout-security';

/** The alert tag every seeded alert carries, so a journey finds its own data. */
export const INCIDENT_TAG_PREFIX = 'az:incident:';
/** The tag a proposal's creation leaves on the alerts it concerns. */
export const PROPOSAL_TAG_PREFIX = 'az:proposal:';

/** A seeded alert document, without its id, its space and its incident tag. */
export interface SeededAlert {
  '@timestamp': string;
  [field: string]: unknown;
}

export interface SeededIncident {
  /** Unique per seeding, and the suffix of every alert's incident tag. */
  incidentId: string;
  alertIds: string[];
  /** The scenario labels, as given. */
  labels: Record<string, string>;
}

export interface IncidentArgs {
  esClient: EsClient;
  spaceId: string;
  /** The alerts index, when not the space's security one. */
  index?: string;
}

const alertsIndex = ({ spaceId, index }: IncidentArgs): string =>
  index ?? `.alerts-security.alerts-${spaceId}`;

const TEMPLATE_READY_TIMEOUT_MS = 180_000;

type AlertsTemplate = Awaited<ReturnType<EsClient['indices']['simulateIndexTemplate']>>['template'];

/** Kibana installs the security alerts template after start, so wait until it resolves. */
const readAlertsTemplate = async (esClient: EsClient): Promise<AlertsTemplate> => {
  const deadline = Date.now() + TEMPLATE_READY_TIMEOUT_MS;
  for (;;) {
    const { template } = await esClient.indices.simulateIndexTemplate({
      name: '.internal.alerts-security.alerts-default-000001',
    });
    const alertFields = (
      template?.mappings?.properties?.kibana as MappingObjectProperty | undefined
    )?.properties?.alert as MappingObjectProperty | undefined;
    if (alertFields?.properties?.workflow_tags?.type === 'keyword') return template;
    if (Date.now() > deadline) {
      throw new Error('The security alerts index template was not installed in time');
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
};

/**
 * Makes sure the space's alerts alias exists before alerts are written to it. A rule's first run
 * installs it; in a fresh space no rule has run, and a write to the bare name would make ES
 * create a plain index that maps `kibana.alert.workflow_tags` as text. The index is created from
 * the security alerts template instead, behind the alias, as the rule would.
 */
const ensureSpaceAlertsIndex = async (esClient: EsClient, spaceId: string): Promise<void> => {
  const alias = `.alerts-security.alerts-${spaceId}`;
  if (await esClient.indices.existsAlias({ name: alias })) return;
  const template = await readAlertsTemplate(esClient);
  try {
    await esClient.indices.create({
      index: `.internal.alerts-security.alerts-${spaceId}-000001`,
      aliases: { [alias]: { is_write_index: true, is_hidden: true } },
      // The alerts mapping has more fields than the default limit. The default space's lifecycle
      // policy is left out: its rollover alias names the default space.
      settings: { hidden: true, mapping: template.settings?.index?.mapping },
      mappings: template.mappings,
    });
  } catch (error) {
    // A rule's first run may have installed it in the meantime.
    if (!(await esClient.indices.existsAlias({ name: alias }))) throw error;
  }
};

/** The tag that marks an alert as part of the incident. */
export const incidentTag = (incidentId: string): string => `${INCIDENT_TAG_PREFIX}${incidentId}`;

const readTags = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((tag): tag is string => typeof tag === 'string') : [];

/** Indexes the alerts with the `az:incident:<id>` tag on every one, and returns what was written. */
export const seedIncident = async ({
  alerts,
  labels = {},
  incidentId = randomUUID(),
  ...args
}: IncidentArgs & {
  alerts: readonly SeededAlert[];
  /** Scenario labels the assertions read back, e.g. `{ outcome: 'fp' }`. */
  labels?: Record<string, string>;
  incidentId?: string;
}): Promise<SeededIncident> => {
  const documents = alerts.map((alert) => {
    const alertId = randomUUID();
    return {
      alertId,
      document: {
        ...alert,
        'kibana.space_ids': [args.spaceId],
        'kibana.alert.uuid': alertId,
        'kibana.alert.workflow_tags': [
          ...readTags(alert['kibana.alert.workflow_tags']),
          incidentTag(incidentId),
        ],
      },
    };
  });
  if (args.index === undefined) {
    await ensureSpaceAlertsIndex(args.esClient, args.spaceId);
  }
  const bulk = await args.esClient.bulk({
    index: alertsIndex(args),
    refresh: 'wait_for',
    operations: documents.flatMap(({ alertId, document }) => [
      { create: { _id: alertId } },
      document,
    ]),
  });
  if (bulk.errors) {
    const failed = bulk.items.filter((item) => item.create?.error).slice(0, 3);
    throw new Error(`Seeding incident ${incidentId} failed: ${JSON.stringify(failed)}`);
  }
  return { incidentId, alertIds: documents.map(({ alertId }) => alertId), labels };
};

/** A proposal an incident's alerts carry, and the alerts that carry it. */
export interface IncidentProposal {
  proposalId: string;
  alertIds: string[];
}

/** Joins the `az:proposal:<id>` tags of the incident's alerts into the proposals they name. */
export const proposalsFor = async ({
  incidentId,
  ...args
}: IncidentArgs & { incidentId: string }): Promise<IncidentProposal[]> => {
  const response = await args.esClient.search<{ 'kibana.alert.workflow_tags'?: string[] }>({
    index: alertsIndex(args),
    size: 1_000,
    query: { term: { 'kibana.alert.workflow_tags': incidentTag(incidentId) } },
  });
  const byProposal = new Map<string, string[]>();
  for (const { _id: id, _source: source } of response.hits.hits) {
    const alertId = id ?? '';
    for (const tag of readTags(source?.['kibana.alert.workflow_tags'])) {
      if (tag.startsWith(PROPOSAL_TAG_PREFIX)) {
        const proposalId = tag.slice(PROPOSAL_TAG_PREFIX.length);
        byProposal.set(proposalId, [...(byProposal.get(proposalId) ?? []), alertId]);
      }
    }
  }
  return [...byProposal].map(([proposalId, alertIds]) => ({ proposalId, alertIds }));
};
