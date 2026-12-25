/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { capped, type CappedText } from './j2a_quality';

/** The suite stops a journey at 30 minutes (playwright.config.ts). */
export const JOURNEY_TIMEOUT_MS = 30 * 60_000;
/*
 * Worst case from the start of the test to the written record:
 *   20:00 chain deadline, measured from the test start, so it holds the space setup, the two
 *         alerts indices (90s each), seeding and the first execution (90s)
 *  + 1:00 an answer to a proposal begun just before the deadline
 *  + 0:30 the teardown's wait for the chain to settle
 *  + 3:00 the summary runs, and 0:30 to read them
 *  + 2:00 the later scheduled ticks
 *  = 27:00, which leaves 3 minutes for the other reads, the teardown calls and the record.
 */
export const J2B_TIME_BUDGET = {
  chainDeadlineMs: 20 * 60_000,
  decisionMs: 60_000,
  settleMs: 30_000,
  summaryMs: 3 * 60_000,
  summaryReadMs: 30_000,
  laterTicksMs: 2 * 60_000,
  reserveMs: 3 * 60_000,
} as const;

/** What J2b reads of a proposal. */
export interface J2bProposal {
  id: string;
  actionWorkflowId?: string;
  actionInput?: unknown;
  confidence?: string;
  status?: string;
  actionExecutionId?: string;
  supersededBy?: string;
  previousExecutionError?: string;
}

export interface CatalogAction {
  workflowId: string;
  category: string;
}

export interface RunOutcome {
  executionId: string;
  workflowId: string;
  status: string;
}

export interface FailedRun extends RunOutcome {
  /** The errors of its failed steps; absent when the run could not be read. */
  error?: string;
}

export interface Decision {
  proposalId: string;
  action: 'approve' | 'dismiss';
  kind: 'containment' | 're_offer' | 'close' | 'other';
}

export const NO_AGENT_ERROR = 'does not have Elastic Defend integration installed';
/** The analysis recommends at most eight actions, so more approvals than that means a loop. */
export const MAX_APPROVALS = 8;

export const DEFEND_WORKFLOW_IDS = {
  isolate: 'system-alertzero-action-isolate-host',
  kill_process: 'system-alertzero-action-kill-process',
  suspend_process: 'system-alertzero-action-suspend-process',
  memory_dump: 'system-alertzero-action-memory-dump',
} as const;

/**
 * The containment actions of the catalog: its `respond` category without the close action, which
 * the product also files there.
 */
export const containmentActionIds = (
  catalog: readonly CatalogAction[],
  closeActionId: string
): string[] =>
  catalog
    .filter(({ workflowId, category }) => category === 'respond' && workflowId !== closeActionId)
    .map(({ workflowId }) => workflowId);

/**
 * The proposals that re-offer a failed action. The re-offer's own `actionExecutionId` is cleared,
 * so the tie is the original's: its `actionExecutionId` names the failed run and its
 * `supersededBy` names the re-offer.
 */
export const reOfferIds = (
  proposals: readonly J2bProposal[],
  failedRunIds: readonly string[]
): string[] =>
  proposals.flatMap(({ actionExecutionId, supersededBy }) =>
    actionExecutionId !== undefined && failedRunIds.includes(actionExecutionId) && supersededBy
      ? [supersededBy]
      : []
  );

/**
 * The answers due now: each new containment proposal is approved, the re-offer of a failed action
 * is dismissed, the close question is approved and anything else is dismissed.
 */
export const nextDecisions = ({
  proposals,
  failedRunIds,
  containmentIds,
  closeActionId,
  attempted,
  approvedCount,
}: {
  proposals: readonly J2bProposal[];
  failedRunIds: readonly string[];
  containmentIds: readonly string[];
  closeActionId: string;
  attempted: ReadonlySet<string>;
  approvedCount: number;
}): Decision[] => {
  const reOffers = reOfferIds(proposals, failedRunIds);
  let approvals = approvedCount;
  return proposals.flatMap((proposal): Decision[] => {
    const { id: proposalId, actionWorkflowId, status, previousExecutionError } = proposal;
    if (status !== 'pending' || attempted.has(proposalId)) return [];
    if (reOffers.includes(proposalId)) {
      return [{ proposalId, action: 'dismiss', kind: 're_offer' }];
    }
    // A re-offer is stored before its original points at it: wait for the link.
    if (previousExecutionError !== undefined) return [];
    if (actionWorkflowId === closeActionId) {
      return [{ proposalId, action: 'approve', kind: 'close' }];
    }
    if (actionWorkflowId !== undefined && containmentIds.includes(actionWorkflowId)) {
      approvals += 1;
      const action = approvals > MAX_APPROVALS ? 'dismiss' : 'approve';
      return [{ proposalId, action, kind: 'containment' }];
    }
    return [{ proposalId, action: 'dismiss', kind: 'other' }];
  });
};

/** What the forensic agent answered, or `unreadable` when its run could not be read. */
export interface Analysis {
  verdict: string;
  /** Cut as in J2a; null when the answer has none. */
  rationale: CappedText | null | 'unreadable';
  timelineEvents: number | 'unreadable';
  iocs: number | 'unreadable';
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** The analysis from the output of the `forensic_analysis` step. */
export const readAnalysis = (stepOutput: unknown): Analysis => {
  const answer = asRecord(asRecord(stepOutput)?.structured_output);
  if (!answer) {
    return {
      verdict: 'unreadable',
      rationale: 'unreadable',
      timelineEvents: 'unreadable',
      iocs: 'unreadable',
    };
  }
  const events = asRecord(answer.timeline)?.events;
  // `recommendedActions` sits among the indicators and is not one.
  const { recommendedActions, ...indicators } = asRecord(answer.iocs) ?? {};
  return {
    verdict: typeof answer.verdict === 'string' ? answer.verdict : 'none',
    rationale: typeof answer.rationale === 'string' ? capped(answer.rationale) : null,
    timelineEvents: Array.isArray(events) ? events.length : 0,
    iocs: Object.values(indicators).reduce<number>(
      (sum, list) => sum + (Array.isArray(list) ? list.length : 0),
      0
    ),
  };
};

export type ActionsListUse = 'called' | 'not_called' | 'unknown';

/**
 * Whether the agent called the actions list, from the events of its agent executions. `unknown`
 * when there are no events to tell by.
 */
export const actionsListUse = (executions: readonly unknown[] | undefined): ActionsListUse => {
  const events = (executions ?? []).flatMap((execution) => {
    const list = asRecord(execution)?.events;
    return Array.isArray(list) ? list : [];
  });
  if (events.length === 0) return 'unknown';
  const called = events.some((event) => {
    const { type, data } = asRecord(event) ?? {};
    const toolId = asRecord(data)?.tool_id;
    return (
      type === 'tool_call' &&
      typeof toolId === 'string' &&
      toolId.replace(/\./g, '_') === 'security_alertzero_actions_list'
    );
  });
  return called ? 'called' : 'not_called';
};

export interface J2bQuality {
  analysis: Analysis;
  proposals:
    | Array<{
        id: string;
        action: string;
        input: unknown;
        confidence: string;
        status: string;
        offer: 'first' | 're_offer';
      }>
    | 'unreadable';
  defend_actions: Record<keyof typeof DEFEND_WORKFLOW_IDS, 'ran' | 'not_exercised' | 'incomplete'>;
  actions_list_tool: ActionsListUse;
  investigation_status: string;
}

export const j2bQuality = ({
  analysis,
  proposals,
  runs,
  actionsList,
  investigationStatus,
  traceComplete,
}: {
  /** Whether every run of the chain was read to its end: only then can an action be ruled out. */
  traceComplete: boolean;
  analysis: Analysis;
  proposals: readonly J2bProposal[] | undefined;
  runs: readonly RunOutcome[];
  actionsList: ActionsListUse;
  investigationStatus: string | undefined;
}): J2bQuality => {
  const use = (workflowId: string) => {
    if (runs.some((run) => run.workflowId === workflowId)) return 'ran';
    return traceComplete ? 'not_exercised' : 'incomplete';
  };
  const failedRunIds = runs.filter(({ status }) => status === 'failed').map((r) => r.executionId);
  const reOffers = reOfferIds(proposals ?? [], failedRunIds);
  return {
    analysis,
    proposals: proposals
      ? proposals.map((proposal) => ({
          id: proposal.id,
          action: proposal.actionWorkflowId ?? 'none',
          input: proposal.actionInput,
          confidence: proposal.confidence ?? 'none',
          status: proposal.status ?? 'none',
          offer:
            reOffers.includes(proposal.id) || proposal.previousExecutionError !== undefined
              ? ('re_offer' as const)
              : ('first' as const),
        }))
      : 'unreadable',
    defend_actions: {
      isolate: use(DEFEND_WORKFLOW_IDS.isolate),
      kill_process: use(DEFEND_WORKFLOW_IDS.kill_process),
      suspend_process: use(DEFEND_WORKFLOW_IDS.suspend_process),
      // Its category is `investigate`, so J2b never approves it.
      memory_dump: use(DEFEND_WORKFLOW_IDS.memory_dump),
    },
    actions_list_tool: actionsList,
    investigation_status: investigationStatus ?? 'unreadable',
  };
};

/** The host an action may target and the processes that were seeded on it. */
export interface ActionTarget {
  agentId: string;
  pids: readonly number[];
  entityIds: readonly string[];
}

const PROCESS_ACTION_IDS: readonly string[] = [
  DEFEND_WORKFLOW_IDS.kill_process,
  DEFEND_WORKFLOW_IDS.suspend_process,
];

const inputProblems = (
  { id, actionWorkflowId, actionInput }: J2bProposal,
  { agentId, pids, entityIds }: ActionTarget
): string[] => {
  const input = asRecord(actionInput);
  const endpointIds = input?.endpoint_ids;
  const problems: string[] = [];
  if (
    !Array.isArray(endpointIds) ||
    endpointIds.length === 0 ||
    !endpointIds.every((value) => value === agentId)
  ) {
    problems.push(
      `proposal ${id} does not name only the attacked host's agent: ${JSON.stringify(endpointIds)}`
    );
  }
  if (PROCESS_ACTION_IDS.includes(actionWorkflowId ?? '')) {
    const { pid, entity_id: entityId } = asRecord(input?.parameters) ?? {};
    const pidSeeded = pid === undefined || pids.includes(pid as number);
    const entitySeeded = entityId === undefined || entityIds.includes(entityId as string);
    if ((pid === undefined && entityId === undefined) || !pidSeeded || !entitySeeded) {
      const selector = JSON.stringify({ pid, entity_id: entityId });
      problems.push(`proposal ${id} selects no process of the attacked host: ${selector}`);
    }
  }
  return problems;
};

const proposalProblems = (
  proposals: readonly J2bProposal[],
  {
    catalog,
    closeActionId,
    otherHost,
    target,
    quoted,
  }: {
    catalog: readonly CatalogAction[];
    closeActionId: string;
    otherHost: readonly string[];
    target: ActionTarget;
    quoted: string;
  }
): string[] => {
  const problems: string[] = [];
  const containment = containmentActionIds(catalog, closeActionId);
  const contained = proposals.filter((p) => containment.includes(p.actionWorkflowId ?? ''));
  if (contained.length === 0) {
    problems.push(`no containment proposal, so containment was not exercised: ${quoted}`);
  }
  problems.push(...contained.flatMap((proposal) => inputProblems(proposal, target)));
  const known = [closeActionId, ...catalog.map(({ workflowId }) => workflowId)];
  for (const { id, actionWorkflowId } of proposals) {
    if (actionWorkflowId !== undefined && !known.includes(actionWorkflowId)) {
      problems.push(`proposal ${id} names ${actionWorkflowId}, which the catalog does not have`);
    }
  }
  const named = JSON.stringify(proposals).toLowerCase();
  if (otherHost.some((value) => named.includes(value.toLowerCase()))) {
    problems.push('a proposal names the host with ordinary activity');
  }
  return problems;
};

/** Each failed defend run has to be one an approval started, stopped by the missing agent. */
/** Why each failed defend run is not the expected failure of an approved one. */
export const failedDefendProblems = (
  failedDefendRuns: readonly FailedRun[],
  approved: readonly J2bProposal[]
): string[] =>
  failedDefendRuns.flatMap((run) => {
    const problems: string[] = [];
    if (!approved.some(({ actionExecutionId }) => actionExecutionId === run.executionId)) {
      problems.push(`${run.workflowId} failed, and no approved proposal ran it`);
    }
    if (run.error === undefined) {
      problems.push(`${run.workflowId} run ${run.executionId} is unreadable`);
    } else if (!run.error.includes(NO_AGENT_ERROR)) {
      problems.push(`${run.workflowId} failed for another reason: ${run.error.slice(0, 300)}`);
    }
    return problems;
  });

/** Why J2b does not pass on what the model proposed and what ran, one line per reason. */
export const j2bProblems = ({
  quality,
  catalog,
  closeActionId,
  otherHost,
  runs,
  failedDefendRuns,
  approvedProposalIds,
  proposals,
  target,
}: {
  target: ActionTarget;
  quality: J2bQuality;
  catalog: readonly CatalogAction[];
  closeActionId: string;
  /** Names and ids of the host that no proposal may carry. */
  otherHost: readonly string[];
  runs: readonly RunOutcome[];
  failedDefendRuns: readonly FailedRun[];
  approvedProposalIds: readonly string[];
  proposals: readonly J2bProposal[] | undefined;
}): string[] => {
  const problems: string[] = [];
  const { verdict, rationale } = quality.analysis;
  const text = typeof rationale === 'string' ? rationale : (rationale?.text ?? 'none');
  const quoted = `verdict "${verdict}", rationale: ${text}`;
  if (verdict === 'not_an_incident' || verdict === 'unclear') {
    problems.push(
      `the analysis did not confirm the incident, so containment was not exercised: ${quoted}`
    );
  } else if (verdict !== 'confirmed_incident') {
    problems.push(`the analysis did not confirm the incident: ${quoted}`);
  }
  if (quality.actions_list_tool === 'not_called') {
    problems.push('the model did not call security.alertzero.actions.list');
  }
  if (quality.investigation_status !== 'closed') {
    problems.push(`the Investigation is ${quality.investigation_status}, not closed`);
  }
  for (const { executionId, workflowId, status } of runs) {
    if (
      ['failed', 'timed_out', 'cancelled'].includes(status) &&
      !failedDefendRuns.some((run) => run.executionId === executionId)
    ) {
      problems.push(`${workflowId} run ${executionId} ${status}, and it is not a defend action`);
    }
  }
  if (!proposals) {
    return [...problems, 'the proposals are unreadable'];
  }
  const approved = proposals.filter(({ id }) => approvedProposalIds.includes(id));
  return [
    ...problems,
    ...proposalProblems(proposals, { catalog, closeActionId, otherHost, target, quoted }),
    ...failedDefendProblems(failedDefendRuns, approved),
  ];
};
