/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { SYSTEM_SECURITY_WORKER_DETECTION_RULE_COVERAGE_ID } from '@kbn/alertzero-common';
import { ELSER_DOWNLOAD_TIMEOUT_MS, type PrebuiltCatalogue } from '@kbn/alertzero-journey-harness';

// Inlined: Playwright's esbuild cannot load the managed YAML behind @kbn/workflows/managed.
const SWEEP_WORKFLOW_ID = 'system-security-coverage-worker';
const ABORT_STALE_WORKFLOW_ID = 'system-security-rule-abort-stale-proposals';
export const COVERAGE_REVIEW_WORKFLOW_ID = 'system-security-coverage-review';
export const RULE_CREATION_WORKFLOW_ID = 'system-security-rule-creation';
const RULE_PREVIEW_WORKFLOW_ID = 'system-security-rule-preview';
const CREATE_PROPOSAL_WORKFLOW_ID = 'system-create-alertzero-proposal';
export const CREATE_RULE_ACTION_ID = 'system-alertzero-action-create-rule';

/** The longest each wait of the J5 run may take. */
export const J5_TIME_BUDGET = {
  /** Fleet downloads the prebuilt rules package from the registry and indexes its rules. */
  prebuiltPackageMs: 5 * 60_000,
  elserMs: ELSER_DOWNLOAD_TIMEOUT_MS,
  firstExecutionMs: 90_000,
  /** Above the 10 minutes each of `coverage_check` and `draft_creation` may take. */
  proposalMs: 25 * 60_000,
  decisionMs: 60_000,
  /** From the decision to the last run of the chain ending. */
  chainSettleMs: 3 * 60_000,
  teardownSettleMs: 30_000,
  summaryMs: 3 * 60_000,
  laterTicksMs: 3 * 60_000,
} as const;

/** Every wait at its longest, plus the seeding, the reads and the cleanup. */
export const J5_TEST_TIMEOUT_MS =
  Object.values(J5_TIME_BUDGET).reduce((sum, ms) => sum + ms, 0) + 10 * 60_000;

export interface J5Rule {
  rule_id: string;
  name: string;
  query?: string;
  enabled: boolean;
}

export interface J5Proposal {
  id: string;
  decision?: string;
  status?: string;
  actionWorkflowId?: string;
  actionExecutionId?: string;
}

export interface QueryMatch {
  rows: number;
}

export interface MatchCheck {
  /** Seeded malicious events found by id: the check has something to match. */
  seeded: number;
  expected: number;
  malicious?: QueryMatch;
  /** The query over each malicious event alone, by id. */
  perId?: Record<string, QueryMatch>;
  /** Over no events: a row here means a row does not stand for a match. */
  none?: QueryMatch;
  /** Only recorded. */
  benign?: QueryMatch;
  error?: string;
}

export interface J5Result {
  /** `coverage_check`'s structured output, as read from the review. */
  verdict: unknown;
  /** `draft_creation`'s structured output, as read from the rule creation run. */
  draft: unknown;
  /** `preview_creation`'s output, as read from the rule creation run. */
  preview: unknown;
  /** The proposal the test approved. */
  proposal: J5Proposal | undefined;
  runs: ReadonlyArray<{ executionId: string; workflowId: string }>;
  rules: readonly J5Rule[] | undefined;
  gapStatus: string | undefined;
  match: MatchCheck | undefined;
  /** What the coverage check could have found, read before the worker started. */
  catalogue: PrebuiltCatalogue;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

const MAX_QUOTE = 4_000;
const quote = (value: unknown): string => (JSON.stringify(value) ?? 'nothing').slice(0, MAX_QUOTE);

export const verdictOf = (answer: unknown): string | undefined =>
  text(asRecord(answer)?.verdict) || undefined;

/** The drafted query, or an empty string when the draft has none. */
export const draftedQueryOf = (draft: unknown): string => {
  const query = text(asRecord(asRecord(draft)?.rule)?.query);
  return query.trim() ? query : '';
};

/** The workflows a J5 run must reach: the drafting and its action only after `no_coverage`. */
export const j5ReachedWorkflows = (verdict: string | undefined): string[] => [
  SYSTEM_SECURITY_WORKER_DETECTION_RULE_COVERAGE_ID,
  SWEEP_WORKFLOW_ID,
  ABORT_STALE_WORKFLOW_ID,
  COVERAGE_REVIEW_WORKFLOW_ID,
  CREATE_PROPOSAL_WORKFLOW_ID,
  ...(verdict === 'no_coverage'
    ? [RULE_CREATION_WORKFLOW_ID, RULE_PREVIEW_WORKFLOW_ID, CREATE_RULE_ACTION_ID]
    : []),
];

const draftProblems = (draft: unknown): string[] => {
  const rule = asRecord(asRecord(draft)?.rule) ?? {};
  const missing = ['name', 'description', 'query', 'interval'].filter(
    (field) => !text(rule[field]).trim()
  );
  if (rule.type !== 'esql') missing.push('type esql');
  return missing.length > 0 ? [`the draft is not a valid rule: no ${missing.join(', ')}`] : [];
};

const previewProblems = (preview: unknown): string[] => {
  const output = asRecord(preview);
  return output?.succeeded === true && output.is_aborted === false
    ? []
    : [`the preview of the draft did not run: ${quote(preview)}`];
};

const proposalProblems = ({ proposal, runs }: J5Result): string[] => {
  if (!proposal) {
    return ['approval was not exercised: no proposal to create the rule was approved'];
  }
  const { id, decision, status, actionWorkflowId, actionExecutionId } = proposal;
  const problems: string[] = [];
  if (decision !== 'approved') problems.push(`proposal ${id} is not approved: ${decision}`);
  if (status !== 'succeeded') problems.push(`proposal ${id} did not succeed: ${status}`);
  if (actionWorkflowId !== CREATE_RULE_ACTION_ID) {
    problems.push(`proposal ${id} does not create a rule: ${actionWorkflowId}`);
  }
  const run = runs.find(({ executionId }) => executionId === actionExecutionId);
  if (!actionExecutionId || run?.workflowId !== CREATE_RULE_ACTION_ID) {
    problems.push(`the action run of proposal ${id} is not in the trace: ${actionExecutionId}`);
  }
  return problems;
};

const ruleProblems = ({ rules, draft }: J5Result): string[] => {
  if (!rules) return ['the rules of the space are unreadable'];
  const query = draftedQueryOf(draft);
  return rules.some((rule) => rule.query?.trim() === query.trim())
    ? []
    : [`no rule of the space has the drafted query: ${quote(rules)}`];
};

/** Whether the query has a STATS command, so one row may need several events. */
export const isAggregating = (query: string): boolean =>
  /\|\s*(inline\s*)?stats\b/i.test(
    query.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|\/\/.*|\/\*[\s\S]*?\*\//g, ' ')
  );

const matchProblems = ({ match, draft }: J5Result): string[] => {
  if (!match || match.expected === 0 || match.seeded !== match.expected) {
    return [
      `the match check was not exercised: ${match?.seeded} of ${match?.expected} malicious events are searchable`,
    ];
  }
  if (!match.malicious || !match.none) {
    return [`the drafted query did not run over the seeded events: ${match.error}`];
  }
  if (match.none.rows > 0) {
    return ['the drafted query returns a row when no event matches'];
  }
  if (match.malicious.rows === 0) {
    return ['the drafted query matches none of the malicious events'];
  }
  if (isAggregating(draftedQueryOf(draft))) {
    return [];
  }
  const perId = Object.entries(match.perId ?? {});
  if (perId.length !== match.expected) {
    return [
      `the match check was not exercised: the drafted query ran alone over ${perId.length} of ${match.expected} malicious events: ${match.error}`,
    ];
  }
  const missed = perId.filter(([, { rows }]) => rows === 0).map(([id]) => id);
  return missed.length === 0
    ? []
    : [`the drafted query misses the malicious events ${missed.join(', ')}`];
};

/** Why J5 does not pass, one line per reason, each followed by what the model answered. */
export const j5Problems = (result: J5Result): string[] => {
  const { verdict: answer, draft, gapStatus } = result;
  const checked = `the coverage check answered ${quote(answer)}`;
  const verdict = verdictOf(answer);
  if (verdict === undefined) {
    return [`the coverage check was not exercised: no readable verdict; ${checked}`];
  }
  if (verdict !== 'no_coverage') {
    const named = asRecord(answer) ?? {};
    return [
      `not_exercised: the model answered ${verdict} and named the rule "${text(
        named.rule_name
      )}" (${text(named.rule_id)}), so no rule was drafted; ${checked}`,
    ];
  }
  const drafted = `the model drafted ${quote(draft)}`;
  const invalid = draftProblems(draft);
  if (invalid.length > 0) {
    return invalid.map((problem) => `${problem}; ${drafted}`);
  }
  return [
    ...previewProblems(result.preview),
    ...proposalProblems(result),
    ...ruleProblems(result),
    ...(gapStatus === 'processed' ? [] : [`the gap is not marked processed: ${gapStatus}`]),
    ...matchProblems(result),
  ].map((problem) => `${problem}; ${drafted}`);
};

export const j5Quality = (result: J5Result) => {
  const verdict = verdictOf(result.verdict);
  return {
    verdict: verdict ?? 'unreadable',
    exercised: verdict === 'no_coverage' ? 'exercised' : 'not_exercised',
    coverage_answer: result.verdict ?? 'unreadable',
    draft: result.draft ?? 'none',
    preview: result.preview ?? 'none',
    proposal: result.proposal ?? 'none',
    gap_status: result.gapStatus ?? 'unreadable',
    match: result.match ?? 'not_checked',
    prebuilt_catalogue: result.catalogue,
  };
};
