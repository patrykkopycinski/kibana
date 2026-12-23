/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { randomBytes } from 'crypto';
import { expect } from '@kbn/scout-security/api';
import type { EsClient } from '@kbn/scout-security';
import type { SeededAlert } from '@kbn/alertzero-journey-harness';

/** The workflows of the J1 chain, as the managed definitions name them. */
export const J1_WORKFLOWS = {
  triage: 'system-security-floor-alert-triage',
  batch: 'system-security-floor-alert-triage-batch',
  analysis: 'system-security-floor-alert-analysis',
  review: 'system-security-floor-alert-triage-review',
  revoke: 'system-security-floor-alert-triage-revoke-decision',
  proposal: 'system-create-alertzero-proposal',
  closeFp: 'system-alertzero-action-close-alerts-fp',
} as const;

export const CLOSED_BY_DECISION_TAG_PREFIX = 'az:closed_by_decision:';
export const ALERTS_INDEX_PATTERN = '.alerts-security.alerts-*';

/**
 * Four alerts on one rule: two false positives, then two true positives. They carry the fields
 * the pattern key and the analysis read, and nothing a previous sweep left behind: open,
 * untagged and recent, which is what the sweep plans. The two groups differ in
 * `process.executable` and `user.name`, so they land in two patterns and only the false
 * positives are ever proposed for closure.
 */
export const j1AlertDocuments = (spaceId: string, ruleId: string): SeededAlert[] => {
  const now = new Date().toISOString();
  return [false, false, true, true].map((truePositive): SeededAlert => ({
    '@timestamp': now,
    'event.kind': 'signal',
    'event.category': ['process'],
    'event.type': ['start'],
    'kibana.space_ids': [spaceId],
    'kibana.alert.start': now,
    'kibana.alert.risk_score': truePositive ? 75 : 21,
    'kibana.alert.rule.uuid': ruleId,
    'kibana.alert.rule.name': 'J1 triage rule',
    'kibana.alert.rule.rule_type_id': 'siem.queryRule',
    'kibana.alert.rule.consumer': 'siem',
    'kibana.alert.rule.producer': 'siem',
    'kibana.alert.status': 'active',
    'kibana.alert.workflow_status': 'open',
    'kibana.alert.workflow_tags': [],
    host: { name: 'j1-host' },
    user: { name: truePositive ? 'j1-unknown' : FALSE_POSITIVE_MARKER },
    'process.executable': truePositive ? '/tmp/unknown-binary' : '/usr/local/bin/backup-sync',
  }));
};

export const newRuleId = (): string => `scout-j1-rule-${randomBytes(4).toString('hex')}`;

/** The number of alerts `j1AlertDocuments` writes; the first half are the false positives. */
export const J1_ALERT_COUNT = 4;

/** The state of one alert, as the triage leaves it. */
export interface AlertState {
  status: string;
  reason?: string;
  tags: string[];
}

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

/** The decision id an alert was closed under, from its `az:closed_by_decision:<id>` tag. */
export const closedByDecision = (tags: readonly string[]): string | undefined =>
  tags
    .find((tag) => tag.startsWith(CLOSED_BY_DECISION_TAG_PREFIX))
    ?.slice(CLOSED_BY_DECISION_TAG_PREFIX.length);

/** A string only the false-positive alerts carry, so the scripted model can tell them apart. */
const FALSE_POSITIVE_MARKER = 'j1-backup';

/**
 * The scripted classification answer. The batch classification is an `ai.prompt` step with a
 * schema, so it forces an `extract_structured_response` tool call whose arguments are
 * `{ response: <schema> }`. The analysis wraps each alert in `<alert id="...">` and renders
 * `user.name` inside the block, so the answer keys on the request text: the blocks whose prompt
 * says they are false positives get a high-confidence false-positive verdict, every other alert
 * a true-positive one.
 */
export const classificationReply = (requestText: string): Record<string, unknown> => {
  const blocks = requestText.split('<alert id="').slice(1);
  const verdicts = blocks.map((block) => {
    const id = block.slice(0, block.indexOf('"'));
    const falsePositive = block.includes(FALSE_POSITIVE_MARKER);
    return {
      id,
      classification: falsePositive ? 'false_positive' : 'true_positive',
      confidence_score: falsePositive ? 0.97 : 0.9,
      rationale: falsePositive
        ? 'Scheduled backup utility on a known host.'
        : 'Unknown executable from a temp path.',
      contributing_factors: falsePositive ? ['known backup tool'] : ['unsigned binary'],
    };
  });
  return { verdicts, batch_summary: 'Scripted J1 classification.' };
};
