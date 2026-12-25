/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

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

/** The containment actions of the catalog: its `respond` category. */
export const respondIds = (catalog: readonly CatalogAction[]): string[] =>
  catalog.filter(({ category }) => category === 'respond').map(({ workflowId }) => workflowId);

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
  rationale: string;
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
    rationale: typeof answer.rationale === 'string' ? answer.rationale : 'none',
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
  defend_actions: Record<keyof typeof DEFEND_WORKFLOW_IDS, 'ran' | 'not_run' | 'not_exercised'>;
  actions_list_tool: ActionsListUse;
  investigation_status: string;
}

export const j2bQuality = ({
  analysis,
  proposals,
  runs,
  actionsList,
  investigationStatus,
}: {
  analysis: Analysis;
  proposals: readonly J2bProposal[] | undefined;
  runs: readonly RunOutcome[];
  actionsList: ActionsListUse;
  investigationStatus: string | undefined;
}): J2bQuality => {
  const ran = (workflowId: string) => runs.some((run) => run.workflowId === workflowId);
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
      isolate: ran(DEFEND_WORKFLOW_IDS.isolate) ? 'ran' : 'not_run',
      kill_process: ran(DEFEND_WORKFLOW_IDS.kill_process) ? 'ran' : 'not_run',
      suspend_process: ran(DEFEND_WORKFLOW_IDS.suspend_process) ? 'ran' : 'not_run',
      // Its category is `investigate`, so J2b never approves it.
      memory_dump: ran(DEFEND_WORKFLOW_IDS.memory_dump) ? 'ran' : 'not_exercised',
    },
    actions_list_tool: actionsList,
    investigation_status: investigationStatus ?? 'unreadable',
  };
};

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
}: {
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
  const quoted = `verdict "${verdict}", rationale: ${rationale}`;
  if (verdict !== 'confirmed_incident') {
    problems.push(`the analysis did not confirm the incident: ${quoted}`);
  }
  if (quality.investigation_status !== 'closed') {
    problems.push(`the Investigation is ${quality.investigation_status}, not closed`);
  }
  for (const { executionId, workflowId, status } of runs) {
    if (status === 'failed' && !failedDefendRuns.some((run) => run.executionId === executionId)) {
      problems.push(`${workflowId} run ${executionId} failed, and it is not a defend action`);
    }
  }
  if (!proposals) {
    return [...problems, 'the proposals are unreadable'];
  }
  const containment = respondIds(catalog);
  if (!proposals.some((p) => containment.includes(p.actionWorkflowId ?? ''))) {
    problems.push(`no containment proposal: ${quoted}`);
  }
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
  const approved = proposals.filter(({ id }) => approvedProposalIds.includes(id));
  for (const run of failedDefendRuns) {
    if (!approved.some(({ actionExecutionId }) => actionExecutionId === run.executionId)) {
      problems.push(`${run.workflowId} failed, and no approved proposal ran it`);
    }
    if (run.error === undefined) {
      problems.push(`${run.workflowId} run ${run.executionId} is unreadable`);
    } else if (!run.error.includes(NO_AGENT_ERROR)) {
      problems.push(`${run.workflowId} failed for another reason: ${run.error.slice(0, 300)}`);
    }
  }
  return problems;
};
