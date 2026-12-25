/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { EsClient } from '@kbn/scout-security';
import type { FindExceptionListItemsResponse } from '@kbn/securitysolution-exceptions-common/api';
import type { DetectionsApi } from '@kbn/security-solution-test-api-clients/scout';
import {
  readBacktestOutcome,
  readDetectionRule,
  readRuleDefaultExceptionItems,
  type BacktestOutcome,
} from '@kbn/alertzero-journey-harness';
import { ExecutionStatus, type WorkflowExecutionDto } from '@kbn/workflows';
import { pollFor } from '../helpers';
import { findStepOutputObject, type SpaceArgs } from '../review_harness';
import { REVIEWED_TAG } from './common';
import { FP_ALERT_COUNT } from './seed';

export type { BacktestOutcome } from '@kbn/alertzero-journey-harness';

/** The rule as the detection engine returns it. The tests only seed query rules. */
export type RuleState = Extract<
  Awaited<ReturnType<DetectionsApi['readRule']>>['body'],
  { type: 'query' }
>;

/** The backtest counts of the review, or undefined when its output has another shape. */
export const readBacktest = (review: WorkflowExecutionDto): BacktestOutcome | undefined =>
  // The step runs on every review. Without a backtest it reports both runs as not succeeded.
  readBacktestOutcome(findStepOutputObject(review, 'record_preview_outcome'));

/**
 * True when the review ran its backtest. The review skips the step for a change that cannot alert
 * on different events, and `record_preview_outcome` reports not succeeded either way.
 */
export const hasBacktestRun = ({ stepExecutions }: WorkflowExecutionDto): boolean =>
  stepExecutions.some(
    ({ stepId, status }) => stepId === 'run_previews' && status !== ExecutionStatus.SKIPPED
  );

export const readRule = async ({
  id,
  ...space
}: SpaceArgs & { id: string }): Promise<RuleState> => {
  const body = await readDetectionRule<RuleState>(space, id);
  const type: string = body.type;
  if (type !== 'query') {
    throw new Error(`Rule ${id} is a ${type} rule, the tests seed query rules`);
  }
  return body;
};

/** The items of the rule's own exception list, or none when it has no such list. */
export const readRuleExceptionItems = ({
  rule,
  ...space
}: SpaceArgs & { rule: RuleState }): Promise<FindExceptionListItemsResponse['data']> =>
  readRuleDefaultExceptionItems<FindExceptionListItemsResponse['data'][number]>(space, rule);

/** Workflow tags of the rule's alerts, one array per alert. */
export const readAlertTags = async ({
  esClient,
  spaceId,
  ruleId,
}: {
  esClient: EsClient;
  spaceId: string;
  ruleId: string;
}): Promise<string[][]> => {
  const response = await esClient.search<{ 'kibana.alert.workflow_tags'?: string[] }>({
    index: `.alerts-security.alerts-${spaceId}`,
    size: FP_ALERT_COUNT,
    query: { term: { 'kibana.alert.rule.rule_id': ruleId } },
  });
  return response.hits.hits.map(({ _source }) => _source?.['kibana.alert.workflow_tags'] ?? []);
};

/**
 * Waits until every seeded alert of the rule carries `tag` and the reviewed tag, and returns the
 * tags of each alert. The sweep skips alerts by the reviewed tag, so a case that lacks it can
 * start the same review again.
 */
export const waitForAlertTag = (
  esClient: EsClient,
  spaceId: string,
  ruleId: string,
  tag: string
): Promise<string[][]> =>
  pollFor(
    `all ${FP_ALERT_COUNT} alerts to carry ${tag} and ${REVIEWED_TAG}`,
    async () => {
      const found = await readAlertTags({ esClient, spaceId, ruleId });
      return found.length === FP_ALERT_COUNT &&
        found.every((alertTags) => alertTags.includes(tag) && alertTags.includes(REVIEWED_TAG))
        ? found
        : undefined;
    },
    { timeoutMs: 60_000 }
  );
