/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { isEqual } from 'lodash';
import { SYSTEM_SECURITY_WORKER_DETECTION_RULE_TUNING_ID } from '@kbn/alertzero-common';
import {
  FP_ALERT_COUNT,
  PROPOSAL_GATE_WORKFLOW_ID,
  readBacktestOutcome,
  TP_EVENT_COUNT,
} from '@kbn/alertzero-journey-harness';

// Inlined: Playwright's esbuild cannot load the managed YAML behind @kbn/workflows/managed.
export const EDIT_RULE_ACTION_ID = 'system-alertzero-action-edit-rule';
export const ADD_EXCEPTION_ACTION_ID = 'system-alertzero-action-add-rule-exception';

// Inlined: Playwright's esbuild cannot load the managed YAML behind @kbn/workflows/managed.
const TUNING_SWEEP_WORKFLOW_ID = 'system-security-rule-tuning-worker';
export const TUNING_REVIEW_WORKFLOW_ID = 'system-security-rule-tuning-review';
const ABORT_STALE_WORKFLOW_ID = 'system-security-rule-abort-stale-proposals';
const RULE_PREVIEW_WORKFLOW_ID = 'system-security-rule-preview';
const CREATE_PROPOSAL_WORKFLOW_ID = 'system-create-alertzero-proposal';

/** The longest each wait of the J4 run may take. */
export const J4_TIME_BUDGET = {
  alertsAliasMs: 2 * 60_000,
  firstExecutionMs: 90_000,
  /** Above the 10 minutes `tuning_review.yaml` gives `diagnose_rule`. */
  proposalMs: 15 * 60_000,
  decisionMs: 60_000,
  /** From the decision to the last run of the chain ending. */
  chainSettleMs: 3 * 60_000,
  teardownSettleMs: 30_000,
  summaryMs: 3 * 60_000,
  laterTicksMs: 3 * 60_000,
} as const;

/** Every wait at its longest, plus the seeding, the reads and the cleanup. */
export const J4_TEST_TIMEOUT_MS =
  Object.values(J4_TIME_BUDGET).reduce((sum, ms) => sum + ms, 0) + 10 * 60_000;

const CHANGE_TYPES = ['query', 'exception', 'risk_score', 'schedule', 'manual'] as const;
type ChangeType = (typeof CHANGE_TYPES)[number];

export interface RuleState {
  id: string;
  rule_id: string;
  name: string;
  description: string;
  revision: number;
  type: string;
  language: string;
  query: string;
  index: string[];
  filters?: unknown[];
  risk_score: number;
  severity: string;
  interval: string;
  from: string;
  exceptions_list: Array<{ id: string; list_id: string; type: string; namespace_type: string }>;
}

export interface ExceptionItem {
  name: string;
  entries: unknown[];
}

export interface ProcessCounts {
  nginx: number;
  ncat: number;
}

export interface J4Proposal {
  id: string;
  decision?: string;
  status?: string;
  actionWorkflowId?: string;
  actionInput?: unknown;
  actionExecutionId?: string;
}

export interface J4Result {
  /** The output of the review's `record_preview_outcome` step. */
  backtestOutput?: unknown;
  /** `diagnose_rule`'s structured output, as read from the review. */
  diagnosis: unknown;
  /** The proposal the test approved. */
  proposal: J4Proposal | undefined;
  runs: ReadonlyArray<{ executionId: string; workflowId: string }>;
  ruleBefore: RuleState;
  ruleAfter: RuleState | undefined;
  exceptionItems: readonly ExceptionItem[] | undefined;
  /** The preview of the seeded rule, before any change: proves the process check can see both. */
  control: ProcessCounts | undefined;
  /** The preview of the rule after the change, for `query` and `exception`. */
  after: ProcessCounts | undefined;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const MAX_QUOTE = 4_000;

export const changeTypeOf = (diagnosis: unknown): string | undefined => {
  const changeType = asRecord(diagnosis)?.change_type;
  return typeof changeType === 'string' ? changeType : undefined;
};

const isKnown = (changeType: string | undefined): changeType is ChangeType =>
  (CHANGE_TYPES as readonly string[]).includes(changeType ?? '');

export const expectedActionOf = (changeType: string | undefined): string | undefined => {
  if (changeType === 'exception') return ADD_EXCEPTION_ACTION_ID;
  return isKnown(changeType) && changeType !== 'manual' ? EDIT_RULE_ACTION_ID : undefined;
};

/** The workflows a J4 run with this change type must reach. */
export const j4ReachedWorkflows = (changeType: string | undefined): string[] => {
  const action = expectedActionOf(changeType);
  return [
    SYSTEM_SECURITY_WORKER_DETECTION_RULE_TUNING_ID,
    TUNING_SWEEP_WORKFLOW_ID,
    ABORT_STALE_WORKFLOW_ID,
    TUNING_REVIEW_WORKFLOW_ID,
    // The review previews these on a query rule, and never a risk score change.
    ...(changeType === 'query' || changeType === 'exception' || changeType === 'schedule'
      ? [RULE_PREVIEW_WORKFLOW_ID]
      : []),
    CREATE_PROPOSAL_WORKFLOW_ID,
    PROPOSAL_GATE_WORKFLOW_ID,
    ...(action ? [action] : []),
  ];
};

/** Whether the change can alter which events alert, so the process check applies. */
export const changesMatching = (changeType: string | undefined): boolean =>
  changeType === 'query' || changeType === 'exception';

// Mirrors `toApiEntries` of security_solution, which a shared package cannot import: the model
// proposes UI verbs, and the exception list stores `type` plus `included` or `excluded`.
const ENTRY_OPERATORS: Record<string, { type: string; operator: string }> = {
  is: { type: 'match', operator: 'included' },
  is_not: { type: 'match', operator: 'excluded' },
  matches: { type: 'wildcard', operator: 'included' },
  does_not_match: { type: 'wildcard', operator: 'excluded' },
  is_one_of: { type: 'match_any', operator: 'included' },
  is_not_one_of: { type: 'match_any', operator: 'excluded' },
  exists: { type: 'exists', operator: 'included' },
  does_not_exist: { type: 'exists', operator: 'excluded' },
};

const storedEntries = (proposed: unknown): unknown[] | undefined =>
  Array.isArray(proposed)
    ? proposed.map((entry) => {
        const { field, operator, value, values } = asRecord(entry) ?? {};
        const stored = ENTRY_OPERATORS[String(operator)];
        // As `toApiEntries`: the operator picks the operand, and any other one is dropped.
        let operand = stored?.type === 'match_any' ? values : value;
        if (stored?.type === 'exists') operand = undefined;
        return {
          ...stored,
          field,
          ...(operand === undefined ? {} : { value: operand }),
        };
      })
    : undefined;

const proposalProblems = (
  changeType: ChangeType,
  proposal: J4Proposal,
  runs: J4Result['runs']
): string[] => {
  const problems: string[] = [];
  const { id, decision, status, actionWorkflowId, actionExecutionId } = proposal;
  if (decision !== 'approved') {
    problems.push(`proposal ${id} is not approved: ${decision}`);
  }
  if (status !== 'succeeded') {
    problems.push(`proposal ${id} did not succeed: ${status}`);
  }
  if (actionWorkflowId !== expectedActionOf(changeType)) {
    problems.push(
      `proposal ${id} carries ${actionWorkflowId}, not the action of a ${changeType} change`
    );
  }
  const run = runs.find(({ executionId }) => executionId === actionExecutionId);
  if (!actionExecutionId || run?.workflowId !== actionWorkflowId) {
    problems.push(`the action run of proposal ${id} is not in the trace: ${actionExecutionId}`);
  }
  return problems;
};

const appliedProblems = (
  changeType: ChangeType,
  { proposal, ruleBefore, ruleAfter, exceptionItems }: J4Result
): string[] => {
  if (!ruleAfter) return ['the rule is unreadable after the change'];
  const input = asRecord(proposal?.actionInput) ?? {};
  const differs = (field: string, expected: unknown, actual: unknown) =>
    expected !== undefined && isEqual(expected, actual)
      ? []
      : [
          `the rule's ${field} is ${JSON.stringify(actual)}, the proposal says ${JSON.stringify(
            expected
          )}`,
        ];

  if (changeType === 'exception') {
    if (!exceptionItems) return ['the exception items are unreadable'];
    const expected = storedEntries(input.entries);
    const added = exceptionItems.some(
      ({ name, entries }) => name === input.name && isEqual(entries, expected)
    );
    return added
      ? []
      : [
          `the rule has no exception item with the proposed name and entries: ${JSON.stringify(
            exceptionItems
          )}`,
        ];
  }

  const problems: string[] = [];
  if (changeType === 'query') {
    problems.push(...differs('query', input.query, ruleAfter.query));
  } else if (changeType === 'risk_score') {
    problems.push(...differs('risk_score', input.risk_score, ruleAfter.risk_score));
    if (input.severity) {
      problems.push(...differs('severity', input.severity, ruleAfter.severity));
    }
  } else if (changeType === 'schedule') {
    problems.push(...differs('interval', input.interval, ruleAfter.interval));
    problems.push(...differs('from', input.from, ruleAfter.from));
  }
  if (ruleAfter.revision <= ruleBefore.revision) {
    problems.push(`the rule was not changed: still at revision ${ruleAfter.revision}`);
  }
  return problems;
};

const processProblems = ({ control, after }: J4Result): string[] => {
  if (!control || control.nginx !== FP_ALERT_COUNT || control.ncat !== TP_EVENT_COUNT) {
    return [
      `the process check was not exercised: the seeded rule should preview ${FP_ALERT_COUNT} nginx and ${TP_EVENT_COUNT} ncat alerts, got ${JSON.stringify(
        control
      )}`,
    ];
  }
  if (!after) return ['the process check was not exercised: the changed rule has no preview'];
  const problems: string[] = [];
  if (after.ncat !== TP_EVENT_COUNT) {
    problems.push(
      `the changed rule keeps ${after.ncat} of ${TP_EVENT_COUNT} true positives (ncat)`
    );
  }
  if (after.nginx !== 0) {
    problems.push(`the changed rule still alerts on ${after.nginx} false positives (nginx)`);
  }
  return problems;
};

/** A completed preview run proves nothing: the preview workflow continues on failure. */
const backtestProblems = (changeType: ChangeType, output: unknown): string[] => {
  if (changeType !== 'query' && changeType !== 'exception' && changeType !== 'schedule') return [];
  const outcome = readBacktestOutcome(asRecord(output));
  if (!outcome) return ['the backtest is unreadable'];
  const problems: string[] = [];
  if (!outcome.current_succeeded) problems.push("the backtest's preview of the rule failed");
  if (!outcome.proposed_succeeded) {
    problems.push("the backtest's preview of the proposed change failed");
  }
  return problems;
};

/** Why J4 does not pass, one line per reason, each followed by what the model answered. */
export const j4Problems = (result: J4Result): string[] => {
  const { diagnosis, proposal, runs } = result;
  const answered = `the model answered ${(JSON.stringify(diagnosis) ?? 'nothing').slice(
    0,
    MAX_QUOTE
  )}`;
  const quoted = (problems: readonly string[]) =>
    problems.map((problem) => `${problem}; ${answered}`);

  const changeType = changeTypeOf(diagnosis);
  if (changeType === undefined) {
    return quoted(['rule tuning was not exercised: the diagnosis is unreadable']);
  }
  if (!isKnown(changeType)) {
    return quoted([`the diagnosis proposes a change J4 cannot check: ${changeType}`]);
  }
  if (changeType === 'manual') {
    return quoted([
      'not_exercised: the model proposed a manual change, which has no action to apply or check',
    ]);
  }
  if (!proposal) {
    return quoted(['approval was not exercised: the review raised no proposal that was approved']);
  }
  return quoted([
    ...proposalProblems(changeType, proposal, runs),
    ...backtestProblems(changeType, result.backtestOutput),
    ...appliedProblems(changeType, result),
    ...(changesMatching(changeType) ? processProblems(result) : []),
  ]);
};

/** The review's backtest: its counts tell no true positive from a false one. */
export const readBacktest = (changeType: string | undefined, output: unknown) => {
  if (changeType === 'risk_score') return 'not_applicable';
  return readBacktestOutcome(asRecord(output)) ?? 'unreadable';
};

export const j4Quality = (result: J4Result) => {
  const changeType = changeTypeOf(result.diagnosis);
  let processCheck: ProcessCounts | 'unreadable' | 'not_applicable' = 'not_applicable';
  if (changesMatching(changeType)) processCheck = result.after ?? 'unreadable';
  return {
    change_type: changeType ?? 'unreadable',
    exercised: changeType === 'manual' ? 'not_exercised' : 'exercised',
    diagnosis: result.diagnosis ?? 'unreadable',
    proposal: result.proposal ?? 'none',
    backtest: readBacktest(changeType, result.backtestOutput),
    process_control: result.control ?? 'unreadable',
    process_after: processCheck,
  };
};
