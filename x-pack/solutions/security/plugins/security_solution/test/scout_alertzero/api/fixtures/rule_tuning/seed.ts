/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { EsClient } from '@kbn/scout-security';
import {
  FP_ALERT_COUNT,
  ruleTuningEventsIndex,
  ruleTuningHistory,
  TUNING_RULE_FROM,
  TUNING_RULE_INTERVAL,
} from '@kbn/alertzero-journey-harness';
import { createDetectionsApi } from '@kbn/security-solution-test-api-clients/scout';
import { pollFor } from '../helpers';
import { expectStatus, type SpaceArgs } from '../review_harness';

export {
  FP_ALERT_COUNT,
  FP_PROCESS_NAME,
  TP_EVENT_COUNT,
  SEEDED_EVENT_COUNT,
} from '@kbn/alertzero-journey-harness';

export interface SeededRule {
  /** Saved-object id. The review reads the rule by it. */
  id: string;
  ruleId: string;
  /** The rule's revision before the review. */
  revision: number;
  /** The data stream that holds the rule's source events. */
  eventsIndex: string;
}

/** The rule id of the rule seeded under `name`. Known before seeding, so cleanup can use it. */
export const reviewRuleId = (name: string): string => `${name}-rule`;

/** The data stream with the source events of the rule seeded under `name`. */
export const reviewEventsIndex = ruleTuningEventsIndex;

/** Creates a query rule with closed false positives and the source events behind them. */
export const seedRuleWithFalsePositives = async ({
  apiClient,
  headers,
  spaceId,
  esClient,
  name,
  query,
  alertTags = [],
  falsePositiveCount = FP_ALERT_COUNT,
}: SpaceArgs & {
  esClient: EsClient;
  name: string;
  query: string;
  /** Added to the workflow tags of every seeded false positive, e.g. the journey's incident tag. */
  alertTags?: readonly string[];
  /** How many closed false positives to seed. The default is the worker's minimum. */
  falsePositiveCount?: number;
}): Promise<SeededRule> => {
  const ruleId = reviewRuleId(name);
  const eventsIndex = reviewEventsIndex(name);
  const created = await createDetectionsApi(apiClient).createRule(
    {
      body: {
        rule_id: ruleId,
        name,
        description: `Scout rule tuning review rule ${name}.`,
        type: 'query',
        language: 'kuery',
        query,
        index: [eventsIndex],
        severity: 'medium',
        risk_score: 40,
        interval: TUNING_RULE_INTERVAL,
        from: TUNING_RULE_FROM,
        enabled: true,
      },
    },
    { headers, kibanaSpace: spaceId }
  );
  expectStatus(`Create rule ${name}`, created);
  // The alerts are written only after the rule's first run has installed the space's alerts
  // alias. A write to that name before the install makes ES create a plain, dynamically mapped
  // index, and the sweep's query then fails on fields that index never mapped.
  await pollFor(
    `the alerts alias of space ${spaceId}`,
    async () =>
      (await esClient.indices.existsAlias({ name: `.alerts-security.alerts-${spaceId}` }))
        ? true
        : undefined,
    { timeoutMs: 120_000, intervalMs: 1_000 }
  );
  const { id, revision } = created.body;

  const history = ruleTuningHistory();
  const eventsBulk = await esClient.bulk({
    index: eventsIndex,
    refresh: 'wait_for',
    operations: history.events.flatMap((document) => [{ create: {} }, document]),
  });
  if (eventsBulk.errors) {
    const failed = eventsBulk.items.filter((item) => item.create?.error).slice(0, 3);
    throw new Error(`Seeding the source events failed: ${JSON.stringify(failed)}`);
  }

  const operations = history
    .alerts({
      spaceId,
      rule: { id, ruleId, name, revision },
      tags: alertTags,
      count: falsePositiveCount,
    })
    .flatMap(({ id: alertId, document }) => [{ create: { _id: alertId } }, document]);
  const bulk = await esClient.bulk({
    index: `.alerts-security.alerts-${spaceId}`,
    refresh: 'wait_for',
    operations,
  });
  if (bulk.errors) {
    const failed = bulk.items.filter((item) => item.create?.error).slice(0, 3);
    throw new Error(`Seeding the false positives failed: ${JSON.stringify(failed)}`);
  }
  return { id, ruleId, revision, eventsIndex };
};
