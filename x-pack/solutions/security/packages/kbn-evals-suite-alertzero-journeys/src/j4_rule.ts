/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  expectStatus,
  FP_PROCESS_NAME,
  PUBLIC_API_HEADERS,
  readDetectionRule,
  readRuleDefaultExceptionItems,
  TP_PROCESS_NAME,
  TUNING_RULE_FROM,
  TUNING_RULE_INTERVAL,
  type SpaceArgs,
} from '@kbn/alertzero-journey-harness';
import type { EsClient } from '@kbn/scout';
import type { ExceptionItem, ProcessCounts, RuleState } from './j4_quality';

const RULES_URL = 'api/detection_engine/rules';

const options = (space: SpaceArgs) => ({
  headers: { ...space.headers, ...PUBLIC_API_HEADERS },
  responseType: 'json' as const,
});

export const createRule = async (
  space: SpaceArgs,
  body: Record<string, unknown>
): Promise<RuleState> => {
  const response = await space.apiClient.post<RuleState>(`s/${space.spaceId}/${RULES_URL}`, {
    ...options(space),
    body,
  });
  expectStatus('Create the rule', response);
  return response.body;
};

/** Deleting the space removes the rule's saved object, but not its scheduled task or API key. */
export const deleteRule = async (space: SpaceArgs, ruleId: string): Promise<void> => {
  const response = await space.apiClient.delete(
    `s/${space.spaceId}/${RULES_URL}?rule_id=${encodeURIComponent(ruleId)}`,
    options(space)
  );
  expectStatus('Delete the rule', response, [200, 404]);
};

export const readRule = (space: SpaceArgs, id: string): Promise<RuleState> =>
  readDetectionRule<RuleState>(space, id);

export const readExceptionItems = (space: SpaceArgs, rule: RuleState): Promise<ExceptionItem[]> =>
  readRuleDefaultExceptionItems<ExceptionItem>(space, rule);

/**
 * Which processes the rule, with its exceptions, alerts on over the seeded events: a rule preview
 * ending at the newest false positive, counted by `process.name`.
 */
export const previewProcesses = async (
  space: SpaceArgs,
  esClient: EsClient,
  rule: RuleState,
  timeframeEnd: string
): Promise<ProcessCounts> => {
  const { type, language, query, index, filters, exceptions_list: exceptions } = rule;
  const response = await space.apiClient.post<{
    previewId?: string;
    isAborted?: boolean;
    logs?: Array<{ errors: string[] }>;
  }>(`s/${space.spaceId}/${RULES_URL}/preview`, {
    ...options(space),
    body: {
      type,
      language,
      query,
      index,
      filters,
      exceptions_list: exceptions,
      name: rule.name,
      description: rule.description,
      risk_score: rule.risk_score,
      severity: rule.severity,
      interval: TUNING_RULE_INTERVAL,
      from: TUNING_RULE_FROM,
      invocationCount: 1,
      timeframeEnd,
    },
  });
  expectStatus('Preview the rule', response);
  const { previewId, isAborted, logs = [] } = response.body;
  const errors = logs.flatMap((log) => log.errors);
  if (!previewId || isAborted || errors.length > 0) {
    throw new Error(`The rule preview did not run: ${JSON.stringify({ isAborted, errors })}`);
  }
  const alias = `.preview.alerts-security.alerts-${space.spaceId}`;
  await esClient.indices.refresh({ index: alias });
  const found = await esClient.search<
    unknown,
    { processes: { buckets: Array<{ key: string; doc_count: number }> } }
  >({
    index: alias,
    size: 0,
    query: { term: { 'kibana.alert.rule.uuid': previewId } },
    aggs: { processes: { terms: { field: 'process.name', size: 10 } } },
  });
  const count = (name: string) =>
    found.aggregations?.processes.buckets.find(({ key }) => key === name)?.doc_count ?? 0;
  return {
    [FP_PROCESS_NAME]: count(FP_PROCESS_NAME),
    [TP_PROCESS_NAME]: count(TP_PROCESS_NAME),
  } as ProcessCounts;
};
