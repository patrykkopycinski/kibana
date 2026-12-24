/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/** Name prefix of the space-scoped connector the journey points at the LLM proxy. */
export const PROXY_CONNECTOR_NAME = 'scout-j2b-proxy';

export const WORKER_ID = 'system-security-forensics-endpoint-analysis';
export const RUN_ANALYSIS_WORKFLOW_ID = 'system-security-forensics-run-endpoint-analysis';
export const PROPOSAL_GATE_WORKFLOW_ID = 'system-security-forensics-proposal-gate';
export const CLOSE_GATE_WORKFLOW_ID = 'system-security-forensics-close-investigation-gate';
export const CREATE_PROPOSAL_WORKFLOW_ID = 'system-create-alertzero-proposal';
export const JOURNAL_NOTE_WORKFLOW_ID = 'system-alertzero-journal-note';
export const CLOSE_ACTION_WORKFLOW_ID =
  'system-alertzero-action-close-attack-discovery-investigation';
export const CLOSE_ATTACK_WORKFLOW_ID = 'system-alertzero-close-attack-and-alerts';

export const FORENSICS_AI_INDEX_ID = 'security-investigations';
export const KI_TYPE = 'security.analyze_endpoint';

/** The tool the forensic agent must call before it proposes any containment. */
export const ACTIONS_LIST_TOOL_NAME = 'security_alertzero_actions_list';

export const DEFEND_ISOLATE_WORKFLOW_ID = 'system-alertzero-action-isolate-host';
export const DEFEND_KILL_WORKFLOW_ID = 'system-alertzero-action-kill-process';
export const DEFEND_SUSPEND_WORKFLOW_ID = 'system-alertzero-action-suspend-process';
export const DEFEND_MEMORY_DUMP_WORKFLOW_ID = 'system-alertzero-action-memory-dump';

export type DefendActionId = 'isolate' | 'kill_process' | 'suspend_process' | 'memory_dump';

export interface DefendAction {
  /** The route segment of the endpoint action API. */
  readonly id: DefendActionId;
  /** The catalog workflow the scripted model recommends. */
  readonly workflowId: string;
  /** The label the endpoint action API reports in its log, asserted on the no-agent answer. */
  readonly name: string;
}

export const DEFEND_ACTIONS: readonly DefendAction[] = [
  { id: 'isolate', workflowId: DEFEND_ISOLATE_WORKFLOW_ID, name: 'Isolate host' },
  { id: 'kill_process', workflowId: DEFEND_KILL_WORKFLOW_ID, name: 'Kill process' },
  { id: 'suspend_process', workflowId: DEFEND_SUSPEND_WORKFLOW_ID, name: 'Suspend process' },
  { id: 'memory_dump', workflowId: DEFEND_MEMORY_DUMP_WORKFLOW_ID, name: 'Memory dump' },
];
