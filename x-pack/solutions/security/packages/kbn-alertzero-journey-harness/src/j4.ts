/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { randomUUID } from 'crypto';
import { expectStatus, PUBLIC_API_HEADERS, type SpaceArgs } from './api';

/** The worker's default minimum is 10 false positives at a 50% rate. */
export const FP_ALERT_COUNT = 10;
/** The process of the false positives. The true positives run another one. */
export const FP_PROCESS_NAME = 'nginx';
export const TP_PROCESS_NAME = 'ncat';
export const TP_EVENT_COUNT = 2;
export const SEEDED_EVENT_COUNT = FP_ALERT_COUNT + TP_EVENT_COUNT;
export const TUNING_RULE_INTERVAL = '5m';
export const TUNING_RULE_FROM = 'now-6m';

/**
 * How long before the test the seeded history happened. The rule looks back 6 minutes, so its
 * own runs never alert on these events. The backtest still replays them, because
 * `rule_tuning_review.yaml` ends it at the newest false positive (`run_previews`,
 * `timeframeEnd: inputs.last_fp_at`). If the review ends the backtest anywhere else, the
 * backtest counts in the tests drop to 0.
 */
const HISTORY_AGE_MS = 2 * 60 * 60_000;
const HISTORY_SPACING_MS = 20_000;

/**
 * The data stream with the source events of the rule seeded under `name`. It matches the
 * `logs-*-*` template, so ES creates a data stream with ECS mappings, and the worker's role can
 * read `logs-*`.
 */
export const ruleTuningEventsIndex = (name: string): string => `logs-${name}-events`;

/**
 * The source events and the closed false positives behind them: FP_ALERT_COUNT events of
 * FP_PROCESS_NAME, each with a closed false positive alert, and TP_EVENT_COUNT events of
 * TP_PROCESS_NAME with no alerts, which a good change keeps alerting on. Every event sits a few
 * seconds before its alert, and all of them inside one rule interval before the newest false
 * positive, so a preview that ends there covers each event once.
 */
export const ruleTuningHistory = (now: number = Date.now()) => {
  const newestAlertAt = now - HISTORY_AGE_MS;
  const eventAt = (i: number): string =>
    new Date(newestAlertAt - i * HISTORY_SPACING_MS - 5_000).toISOString();
  const events = Array.from({ length: SEEDED_EVENT_COUNT }, (_, i) => {
    const isFalsePositive = i < FP_ALERT_COUNT;
    return {
      '@timestamp': eventAt(i),
      'event.kind': 'event',
      'event.category': ['process'],
      'event.type': ['start'],
      'host.name': isFalsePositive ? `web-${i}` : `db-${i}`,
      'user.name': `svc_${i}`,
      'process.name': isFalsePositive ? FP_PROCESS_NAME : TP_PROCESS_NAME,
    };
  });

  const alerts = ({
    spaceId,
    rule,
    tags = [],
    count = FP_ALERT_COUNT,
  }: {
    spaceId: string;
    rule: { id: string; ruleId: string; name: string; revision: number };
    tags?: readonly string[];
    count?: number;
  }) =>
    Array.from({ length: count }, (_, i) => {
      const uuid = randomUUID();
      const timestamp = new Date(newestAlertAt - i * HISTORY_SPACING_MS).toISOString();
      return {
        id: uuid,
        document: {
          '@timestamp': timestamp,
          'event.kind': 'signal',
          'kibana.space_ids': [spaceId],
          'kibana.alert.uuid': uuid,
          'kibana.alert.start': timestamp,
          'kibana.alert.rule.uuid': rule.id,
          'kibana.alert.rule.rule_id': rule.ruleId,
          'kibana.alert.rule.name': rule.name,
          'kibana.alert.rule.revision': rule.revision,
          'kibana.alert.rule.rule_type_id': 'siem.queryRule',
          'kibana.alert.rule.consumer': 'siem',
          'kibana.alert.rule.producer': 'siem',
          'kibana.alert.status': 'active',
          'kibana.alert.workflow_status': 'closed',
          'kibana.alert.workflow_reason': 'false_positive',
          'kibana.alert.workflow_tags': [...tags],
          'kibana.alert.severity': 'medium',
          'kibana.alert.risk_score': 40,
          'host.name': `web-${i}`,
          'user.name': `svc_${i}`,
          'process.name': FP_PROCESS_NAME,
        },
      };
    });

  return { newestAlertAt: new Date(newestAlertAt).toISOString(), events, alerts };
};

/** What the review's backtest counted, from its `record_preview_outcome` step. */
export interface BacktestOutcome {
  current_succeeded: boolean;
  current_alert_count: number;
  proposed_succeeded: boolean;
  proposed_alert_count: number;
}

/** The backtest counts in that step's output, or undefined when it has another shape. */
export const readBacktestOutcome = (
  output: Record<string, unknown> | undefined
): BacktestOutcome | undefined => {
  if (!output) {
    return undefined;
  }
  const currentSucceeded = output.current_succeeded;
  const currentAlertCount = output.current_alert_count;
  const proposedSucceeded = output.proposed_succeeded;
  const proposedAlertCount = output.proposed_alert_count;
  if (
    typeof currentSucceeded !== 'boolean' ||
    typeof currentAlertCount !== 'number' ||
    typeof proposedSucceeded !== 'boolean' ||
    typeof proposedAlertCount !== 'number'
  ) {
    return undefined;
  }
  return {
    current_succeeded: currentSucceeded,
    current_alert_count: currentAlertCount,
    proposed_succeeded: proposedSucceeded,
    proposed_alert_count: proposedAlertCount,
  };
};

const publicOptions = ({ headers }: SpaceArgs) => ({
  headers: { ...headers, ...PUBLIC_API_HEADERS },
  responseType: 'json' as const,
});

/** The rule with saved-object id `id`, as the detection engine returns it. */
export const readDetectionRule = async <TRule>(space: SpaceArgs, id: string): Promise<TRule> => {
  const response = await space.apiClient.get<TRule>(
    `s/${space.spaceId}/api/detection_engine/rules?id=${encodeURIComponent(id)}`,
    publicOptions(space)
  );
  expectStatus(`Read rule ${id}`, response);
  return response.body;
};

/** The items of the rule's own exception list, or none when it has no such list. */
export const readRuleDefaultExceptionItems = async <TItem>(
  space: SpaceArgs,
  rule: {
    exceptions_list: ReadonlyArray<{ list_id: string; type: string; namespace_type: string }>;
  }
): Promise<TItem[]> => {
  const list = rule.exceptions_list.find(({ type }) => type === 'rule_default');
  if (!list) {
    return [];
  }
  const query = new URLSearchParams({
    list_id: list.list_id,
    namespace_type: list.namespace_type,
  });
  const response = await space.apiClient.get<{ data: TItem[] }>(
    `s/${space.spaceId}/api/exception_lists/items/_find?${query}`,
    publicOptions(space)
  );
  expectStatus(`Read the exception items of list ${list.list_id}`, response);
  return response.body.data;
};
