/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { StructuredAnswerPicker, TextReplyPicker } from '@kbn/alertzero-journey-harness';

/** The top-level properties of the FP/TP analysis agent's `structured_answer` schema. */
export const ANALYSIS_SCHEMA_PROPERTIES = [
  'verdict',
  'summary_markdown',
  'rationale_markdown',
  'checks',
  'claims',
] as const;

/** What the review's analysis agent concluded about the attack. */
export type AnalysisVerdict = 'true_positive' | 'false_positive';

export interface AnalysisReply {
  verdict: AnalysisVerdict;
  summary_markdown: string;
  rationale_markdown: string;
}

const ANALYSIS_REPLIES: Record<AnalysisVerdict, AnalysisReply> = {
  true_positive: {
    verdict: 'true_positive',
    summary_markdown: 'The three alerts share one host and one user within minutes.',
    rationale_markdown: 'Alert linkage: the same `host.name` and `user.name` appear in each alert.',
  },
  false_positive: {
    verdict: 'false_positive',
    summary_markdown: 'The alerts come from a test rule against a lab host.',
    rationale_markdown: 'No entity in the chain has a role that makes this a real attack.',
  },
};

/** Whether the two property lists name the same properties, in any order. */
const sameProperties = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && right.every((property) => left.includes(property));

/**
 * Answers the analysis agent's forced `structured_answer` with the scripted verdict, and
 * every other forced call with undefined so the journey harness reports it unanswered.
 */
export const pickAnalysisAnswer =
  (verdict: AnalysisVerdict): StructuredAnswerPicker =>
  (schemaProperties) =>
    sameProperties(schemaProperties, ANALYSIS_SCHEMA_PROPERTIES)
      ? buildAnalysisReply(verdict)
      : undefined;

const buildAnalysisReply = (verdict: AnalysisVerdict): Record<string, unknown> => ({
  ...ANALYSIS_REPLIES[verdict],
  checks: [
    {
      name: 'alert_linkage',
      status: 'completed',
      result: verdict === 'true_positive' ? 'supports' : 'contradicts',
      details: 'Scripted check.',
    },
  ],
  // `alert_link` is one object (the strongest pivot), present when alert_linkage supports.
  claims:
    verdict === 'true_positive'
      ? {
          alert_link: { field: 'host.name', value: 'lab-host-1', alert_ids: ['A1', 'A2'] },
          world: [],
        }
      : { world: [] },
});

/**
 * A reply the agent's output schema accepts and the analysis contract rejects: a verdict with an
 * empty summary. It fails the analysis run at `require_supported_verdict`, which is the
 * journey's fail-closed path. A verdict outside the enum never gets there: the agent rejects the
 * tool call first.
 */
export const INVALID_ANALYSIS_REPLY: Record<string, unknown> = {
  ...buildAnalysisReply('true_positive'),
  summary_markdown: '',
};

/** Answers the analysis with a payload the contract rejects. */
export const pickInvalidAnalysisAnswer: StructuredAnswerPicker = (schemaProperties) =>
  sameProperties(schemaProperties, ANALYSIS_SCHEMA_PROPERTIES) ? INVALID_ANALYSIS_REPLY : undefined;

/**
 * Generation's reply: two insights over three anonymized alerts. The second cites two of the
 * first's three alerts, so the runner groups them as one attack (two shared alerts is its
 * minimum, and two of two is above its overlap ratio): one gets a review, the other an attach
 * to that Investigation. Which one is reviewed differs per run: the runner takes the earliest
 * attack of the group and breaks a tie by attack id, a hash that changes with the run.
 */
export const GENERATION_INSIGHTS = {
  insights: [
    {
      alertIds: ['A1', 'A2', 'A3'],
      title: 'Scripted discovery one',
      summaryMarkdown: 'Three alerts on one host in short succession.',
      detailsMarkdown: 'A1 opened a suspicious process; A2 and A3 followed on the same host.',
    },
    {
      alertIds: ['A2', 'A3'],
      title: 'Scripted discovery two',
      summaryMarkdown: 'Two follow-up alerts from the same user.',
      detailsMarkdown: 'A2 and A3 share the user behind A1.',
    },
  ],
};

const GENERATION_TEXT = `\`\`\`json\n${JSON.stringify(GENERATION_INSIGHTS, null, 2)}\n\`\`\``;

/**
 * Answers every request that forces no tool call with generation's reply. Generation makes
 * two such completions (generate, then refine); the second returns the same insights.
 */
export const pickGenerationReply: TextReplyPicker = () => GENERATION_TEXT;
