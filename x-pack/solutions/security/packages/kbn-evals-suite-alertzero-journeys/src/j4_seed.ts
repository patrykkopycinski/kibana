/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { randomUUID } from 'crypto';

/** The worker's default minimum is 10 false positives at a 50% rate. */
export const FP_COUNT = 10;
/** Events the rule should still alert on after a good change. */
export const TP_COUNT = 2;
export const FP_PROCESS = 'nginx';
export const TP_PROCESS = 'ncat';
/** The seeded rule alerts on every process, so only tuning can tell the two apart. */
export const RULE_QUERY = 'process.name:*';
export const RULE_INTERVAL = '5m';
export const RULE_FROM = 'now-6m';

// Older than the rule's lookback, so its own runs never alert on the seeded events.
const HISTORY_AGE_MS = 2 * 60 * 60_000;
const HISTORY_SPACING_MS = 20_000;

/** A data stream of the `logs-*-*` template, which the worker's role can read. */
export const eventsIndexOf = (spaceId: string): string => `logs-${spaceId}-events`;

/**
 * The source events and the closed false positives behind them. All events sit inside one rule
 * interval before `newestAlertAt`, so a preview that ends there covers each once.
 */
export const j4Seed = (now: number = Date.now()) => {
  const newestAlertAt = now - HISTORY_AGE_MS;
  const eventAt = (i: number): string =>
    new Date(newestAlertAt - i * HISTORY_SPACING_MS - 5_000).toISOString();
  const events = Array.from({ length: FP_COUNT + TP_COUNT }, (_, i) => ({
    '@timestamp': eventAt(i),
    'event.kind': 'event',
    'event.category': ['process'],
    'event.type': ['start'],
    'host.name': i < FP_COUNT ? `web-${i}` : `db-${i}`,
    'user.name': `svc_${i}`,
    'process.name': i < FP_COUNT ? FP_PROCESS : TP_PROCESS,
  }));

  const alerts = ({
    spaceId,
    rule,
    tags,
  }: {
    spaceId: string;
    rule: { id: string; ruleId: string; name: string; revision: number };
    tags: readonly string[];
  }) =>
    Array.from({ length: FP_COUNT }, (_, i) => {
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
          'process.name': FP_PROCESS,
        },
      };
    });

  return { newestAlertAt: new Date(newestAlertAt).toISOString(), events, alerts };
};
