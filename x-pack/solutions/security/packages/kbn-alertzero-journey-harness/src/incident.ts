/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { randomUUID } from 'crypto';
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
