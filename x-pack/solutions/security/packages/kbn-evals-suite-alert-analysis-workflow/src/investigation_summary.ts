/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { HttpHandler } from '@kbn/core/public';
import type { Evaluator, Example } from '@kbn/evals';
import type { ToolingLog } from '@kbn/tooling-log';
import {
  TerminalExecutionStatuses,
  type ExecutionStatus,
  type WorkflowExecutionDto,
} from '@kbn/workflows';
import { WORKFLOWS_API_VERSION } from './constants';

/** Managed workflow that runs the `alertzero.investigation.summarize` step. */
export const INVESTIGATION_SUMMARY_WORKFLOW_ID = 'system-alertzero-investigation-summary';

const AGENT_BUILDER_VERSION = '2023-10-31';
const AGENT_BUILDER_HEADERS = { 'elastic-api-version': AGENT_BUILDER_VERSION };
const SUMMARY_MAX_WORDS = 120;

/** An escalation is always summarized, so the scenarios need no proposal. */
export interface SummaryScenario {
  id: string;
  title: string;
  notes: string[];
  /** Host, user and process names the summary should wrap in single backticks. */
  entities: string[];
}

export interface SummaryExpected {
  entities: string[];
}

export interface SummaryOutput {
  summary?: string;
  executionStatus: ExecutionStatus;
  skipped?: boolean;
  reason?: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const SUMMARY_SCENARIOS: SummaryScenario[] = [
  {
    id: 'ransomware-escalation',
    title: 'Ransomware on web-01',
    notes: [
      'Alert shows vssadmin.exe deleting shadow copies on host web-01 under user jdoe.',
      'Triage confirmed the parent process was winword.exe opened from an email attachment.',
      'Host web-01 was isolated by the on-call analyst.',
    ],
    entities: ['web-01', 'jdoe', 'vssadmin.exe'],
  },
  {
    id: 'scheduled-task-escalation',
    title: 'Scheduled task persistence on db-07',
    notes: [
      'Rule fired on schtasks.exe creating a task on db-07 for user svc-backup.',
      'The task runs a script from C:\\Temp every five minutes.',
    ],
    entities: ['db-07', 'svc-backup', 'schtasks.exe'],
  },
];

const PENDING_WORDS = /\b(pending|awaiting|waiting)\b/i;
const STRUCTURE = /^\s*(#{1,6}\s|[-*+]\s|\d+\.\s|\|)|```/m;

/** Rules of the summary prompt that can be checked without a judge. Returns the broken ones. */
export const findSummaryViolations = (summary: string, entities: string[]): string[] => {
  const violations: string[] = [];
  const words = summary.trim().split(/\s+/).filter(Boolean).length;
  if (words === 0) {
    return ['summary is empty'];
  }
  if (words > SUMMARY_MAX_WORDS) {
    violations.push(`${words} words, the limit is ${SUMMARY_MAX_WORDS}`);
  }
  if (STRUCTURE.test(summary)) {
    violations.push('uses a heading, list, table or code fence');
  }
  if (PENDING_WORDS.test(summary)) {
    violations.push('says something is pending, awaiting or waiting');
  }
  for (const entity of entities) {
    if (summary.replaceAll(`\`${entity}\``, '').includes(entity)) {
      violations.push(`${entity} is not wrapped in backticks`);
    }
  }
  return violations;
};

/** Without a summary there is nothing to grade: `summaryWritten` alone carries that failure. */
const NOT_GRADED = { score: null, label: 'N/A', explanation: 'no summary was written' };

export const summaryFormatFollowed: Evaluator<Example<Record<string, unknown>, SummaryExpected>> = {
  name: 'SummaryFormatFollowed',
  kind: 'CODE',
  direction: 'maximize',
  evaluate: async ({ output, expected }) => {
    const { summary } = output as SummaryOutput;
    if (!summary?.trim()) {
      return NOT_GRADED;
    }
    const violations = findSummaryViolations(summary, expected?.entities ?? []);
    return {
      score: violations.length === 0 ? 1 : 0,
      label: violations.length === 0 ? 'follows the prompt' : 'breaks the prompt',
      explanation: violations.length === 0 ? 'ok' : violations.join('; '),
      metadata: { violations },
    };
  },
};

export const summaryMentionsEntities: Evaluator<Example<Record<string, unknown>, SummaryExpected>> =
  {
    name: 'SummaryMentionsEntities',
    kind: 'CODE',
    direction: 'maximize',
    evaluate: async ({ output, expected }) => {
      const { summary } = output as SummaryOutput;
      if (!summary?.trim()) {
        return NOT_GRADED;
      }
      const entities = expected?.entities ?? [];
      const found = entities.filter((entity) => summary.includes(entity));
      return {
        score: entities.length === 0 ? null : found.length / entities.length,
        label: found.length === entities.length ? 'complete' : 'missing entities',
        explanation: `${found.length} of ${entities.length} entities named`,
        metadata: { found },
      };
    },
  };

export const summaryWritten: Evaluator = {
  name: 'SummaryWritten',
  kind: 'CODE',
  direction: 'maximize',
  evaluate: async ({ output }) => {
    const { summary, executionStatus, skipped, reason } = output as SummaryOutput;
    const written = executionStatus === 'completed' && !skipped && Boolean(summary?.trim());
    return {
      score: written ? 1 : 0,
      label: written ? 'written' : 'not written',
      explanation: written
        ? 'ok'
        : `execution ${executionStatus}${skipped ? `, skipped (${reason ?? 'unknown'})` : ''}`,
    };
  },
};

/** Creates an empty escalation. Returns the conversation id. */
export const createEscalation = async (
  fetch: HttpHandler,
  { title }: SummaryScenario
): Promise<string> => {
  const { id } = (await fetch('/api/agent_builder/conversations', {
    method: 'POST',
    version: AGENT_BUILDER_VERSION,
    headers: AGENT_BUILDER_HEADERS,
    body: JSON.stringify({
      title,
      template_id: 'escalation',
      access_control: { access_mode: 'public' },
    }),
  })) as { id: string };
  return id;
};

/** Adds the scenario's notes to the escalation's timeline. */
export const addNotes = async (
  fetch: HttpHandler,
  id: string,
  { notes }: SummaryScenario
): Promise<void> => {
  await fetch(`/api/agent_builder/conversations/${id}/_add_events`, {
    method: 'POST',
    version: AGENT_BUILDER_VERSION,
    headers: AGENT_BUILDER_HEADERS,
    body: JSON.stringify({
      events: notes.map((text) => ({ type: 'text_note', data: { text } })),
    }),
  });
};

export const deleteConversation = async (fetch: HttpHandler, id: string): Promise<void> => {
  await fetch(`/api/agent_builder/conversations/${id}`, {
    method: 'DELETE',
    version: AGENT_BUILDER_VERSION,
    headers: AGENT_BUILDER_HEADERS,
  });
};

/**
 * Runs the managed summary workflow on the conversation and reads the summary it wrote to
 * `metadata.summary`. The run is started directly, so it does not depend on the 10 second quiet
 * period of the `ai.conversation.updated` trigger. Throws when the run does not finish in time, so
 * a slow stack is not scored as a missing summary.
 */
export const runInvestigationSummary = async ({
  fetch,
  log,
  conversationId,
  maxWaitMs = 5 * 60_000,
  pollIntervalMs = 3_000,
}: {
  fetch: HttpHandler;
  log: ToolingLog;
  conversationId: string;
  maxWaitMs?: number;
  pollIntervalMs?: number;
}): Promise<SummaryOutput> => {
  const { workflowExecutionId } = (await fetch(
    `/api/workflows/workflow/${INVESTIGATION_SUMMARY_WORKFLOW_ID}/run`,
    {
      method: 'POST',
      version: WORKFLOWS_API_VERSION,
      headers: { 'elastic-api-version': WORKFLOWS_API_VERSION },
      body: JSON.stringify({ inputs: { event: { conversationId } } }),
    }
  )) as { workflowExecutionId: string };
  log.info(`Started investigation summary execution ${workflowExecutionId}`);

  const deadline = Date.now() + maxWaitMs;
  let execution: WorkflowExecutionDto | undefined;
  while (Date.now() < deadline) {
    execution = (await fetch(`/api/workflows/executions/${workflowExecutionId}`, {
      method: 'GET',
      version: WORKFLOWS_API_VERSION,
      headers: { 'elastic-api-version': WORKFLOWS_API_VERSION },
      query: { includeOutput: true },
    })) as WorkflowExecutionDto;
    if (TerminalExecutionStatuses.includes(execution.status)) {
      break;
    }
    await sleep(pollIntervalMs);
  }
  if (!execution || !TerminalExecutionStatuses.includes(execution.status)) {
    throw new Error(
      `Execution ${workflowExecutionId} did not finish in ${maxWaitMs} ms (status: ${
        execution?.status ?? 'unknown'
      })`
    );
  }

  const step = execution.stepExecutions.find(({ stepId }) => stepId === 'summarize');
  const stepOutput = (step?.output ?? {}) as { skipped?: boolean; reason?: string };
  const conversation = (await fetch(`/api/agent_builder/conversations/${conversationId}`, {
    method: 'GET',
    version: AGENT_BUILDER_VERSION,
    headers: AGENT_BUILDER_HEADERS,
  })) as { metadata?: { summary?: unknown } };
  const { summary } = conversation.metadata ?? {};
  return {
    summary: typeof summary === 'string' ? summary : undefined,
    executionStatus: execution.status,
    skipped: stepOutput.skipped,
    reason: stepOutput.reason,
  };
};
