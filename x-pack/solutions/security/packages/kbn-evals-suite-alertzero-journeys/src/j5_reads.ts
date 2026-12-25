/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { expectStatus, PUBLIC_API_HEADERS, type SpaceArgs } from '@kbn/alertzero-journey-harness';
import type { EsClient } from '@kbn/scout';
import type { J5Rule, QueryMatch } from './j5_quality';

/** Every rule of the space. */
export const readSpaceRules = async (space: SpaceArgs): Promise<J5Rule[]> => {
  const response = await space.apiClient.get<{ data: J5Rule[] }>(
    `s/${space.spaceId}/api/detection_engine/rules/_find?per_page=100`,
    { headers: { ...space.headers, ...PUBLIC_API_HEADERS }, responseType: 'json' }
  );
  expectStatus('List the rules of the space', response);
  return response.body.data;
};

/**
 * What the drafted ES|QL query returns over the seeded events with these ids only. The ids are a
 * request filter, so a query that aggregates is judged the same way as one that does not.
 */
export const matchQuery = async (
  esClient: EsClient,
  query: string,
  ids: readonly string[]
): Promise<QueryMatch> => {
  const { values } = await esClient.esql.query({
    query,
    filter: { ids: { values: [...ids] } },
  });
  return { rows: values.length };
};

/** How many of the seeded events with these ids are searchable: proves the match check can see. */
export const countEvents = async (
  esClient: EsClient,
  index: string,
  ids: readonly string[]
): Promise<number> => (await esClient.count({ index, query: { ids: { values: [...ids] } } })).count;
