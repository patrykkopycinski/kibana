/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { StructuredAnswerPicker, ToolCallPicker } from '@kbn/alertzero-journey-harness';
import type { LLMMessage } from '@kbn/ftr-llm-proxy';
import { ACTIONS_LIST_TOOL_NAME, DEFEND_ISOLATE_WORKFLOW_ID, type DefendAction } from './constants';

/** The top-level properties of the forensic agent's `structured_answer` schema. */
export const ANALYSIS_SCHEMA_PROPERTIES = [
  'verdict',
  'propose',
  'rationale',
  'timeline',
  'iocs',
  'recommendedActions',
] as const;

/** The Elastic Defend agent ids the journey seeds, keyed by role. */
export interface SeededEndpoints {
  investigated: string;
  other: string;
}

/** How the scripted forensic agent ends its analysis. */
export type AnalysisOutcome =
  | { kind: 'defend'; action: DefendAction }
  | { kind: 'benign' }
  | { kind: 'invalid' };

/** Whether the two property lists name the same properties, in any order. */
const sameProperties = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && right.every((property) => left.includes(property));

/**
 * The `actionInput` of one defend action, filled from the "evidence": the investigated host's
 * agent id, and the pid of a process on it.
 */
export const defendActionInput = (
  action: DefendAction,
  endpoints: SeededEndpoints
): Record<string, unknown> => {
  const endpointIds = [endpoints.investigated];
  switch (action.id) {
    case 'isolate':
      return { endpoint_ids: endpointIds, comment: 'Scripted containment.' };
    case 'kill_process':
      return { endpoint_ids: endpointIds, parameters: { pid: 4242 } };
    case 'suspend_process':
      return { endpoint_ids: endpointIds, parameters: { pid: 4242 } };
    case 'memory_dump':
      return { endpoint_ids: endpointIds, parameters: { type: 'process', pid: 4242 } };
  }
};

const buildAnalysisReply = (outcome: AnalysisOutcome, endpoints: SeededEndpoints) => {
  const end = new Date();
  const start = new Date(end.getTime() - 60 * 60_000);
  const base = {
    rationale:
      'This is a real incident. A process on the host wrote ransom notes within the window.',
    timeline: { window: { start: start.toISOString(), end: end.toISOString() }, events: [] },
    iocs: {},
  };
  if (outcome.kind === 'benign') {
    return { ...base, verdict: 'not_an_incident', propose: false, recommendedActions: [] };
  }
  if (outcome.kind === 'invalid') {
    // A catalog action without the `endpoint_ids` its input schema requires: no Proposal may be
    // created for it.
    return {
      ...base,
      verdict: 'confirmed_incident',
      propose: true,
      recommendedActions: [
        {
          actionWorkflowId: DEFEND_ISOLATE_WORKFLOW_ID,
          actionInput: {},
          title: 'Containment',
          comment: 'Scripted.',
          confidence: 'high',
        },
      ],
    };
  }
  return {
    ...base,
    verdict: 'confirmed_incident',
    propose: true,
    recommendedActions: [
      {
        actionWorkflowId: outcome.action.workflowId,
        actionInput: defendActionInput(outcome.action, endpoints),
        title: `${outcome.action.name} ${endpoints.investigated}`,
        comment: 'Scripted containment of the investigated host.',
        confidence: 'high',
      },
    ],
  };
};

/** Answers the forensic agent's forced `structured_answer` with the scripted outcome. */
export const pickAnalysisAnswer =
  (outcome: AnalysisOutcome, endpoints: SeededEndpoints): StructuredAnswerPicker =>
  (schemaProperties) =>
    sameProperties(schemaProperties, ANALYSIS_SCHEMA_PROPERTIES)
      ? buildAnalysisReply(outcome, endpoints)
      : undefined;

const CATALOG_CALL_ID = 'call_actions_list';

/** Whether this turn already carries the result of the catalog call. */
const hasCatalogResult = (messages: Array<Record<string, unknown>> | undefined): boolean =>
  (messages ?? []).some(({ tool_call_id: toolCallId }) => toolCallId === CATALOG_CALL_ID);

/**
 * Calls the action catalog once per agent turn, before the agent answers. The request that
 * offers the catalog tool and carries no tool result yet gets one tool call, `["respond"]` as
 * the workflow instructs; every later request falls through to the structured answer.
 */
export const pickCatalogToolCall: ToolCallPicker = (body) => {
  const tools = body.tools ?? [];
  const offered = tools.some(({ function: { name } }) => name === ACTIONS_LIST_TOOL_NAME);
  const messages = body.messages as unknown as Array<Record<string, unknown>> | undefined;
  if (!offered || hasCatalogResult(messages)) {
    return undefined;
  }
  return {
    role: 'assistant',
    content: null,
    tool_calls: [
      {
        id: CATALOG_CALL_ID,
        type: 'function',
        function: {
          name: ACTIONS_LIST_TOOL_NAME,
          arguments: JSON.stringify({ categories: ['respond'] }),
        },
      },
    ],
  } satisfies LLMMessage as LLMMessage;
};
