/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { isTerminalStatus } from '@kbn/workflows';
import type { ChainTrace } from './chain';

export interface ExpectedJourney {
  /** Workflows the chain must run. */
  reached: readonly string[];
  /** Workflows the chain must not run, e.g. the action behind a dismissed proposal. */
  skipped?: readonly string[];
  /** Workflows that must end failed: the journey's fail-closed path. */
  failedClosed?: readonly string[];
}

export interface JourneyVerdict {
  /** Each expected workflow and what the chain did with it. */
  workflows: Record<string, 'reached' | 'skipped' | 'failed_closed' | 'missing' | 'unexpected'>;
  /** The reasons the verdict is not a pass. */
  problems: string[];
  passed: boolean;
}

/** Compares the trace with what the journey expects: reached, skipped or failed closed per workflow. */
export const assertJourney = (trace: ChainTrace, expected: ExpectedJourney): JourneyVerdict => {
  const workflows: JourneyVerdict['workflows'] = {};
  const problems: string[] = [];
  const ran = new Map<string, ChainTrace['nodes']>();
  for (const node of trace.nodes) {
    ran.set(node.workflowId, [...(ran.get(node.workflowId) ?? []), node]);
  }
  for (const workflowId of expected.reached) {
    const runs = ran.get(workflowId) ?? [];
    if (runs.length === 0) {
      workflows[workflowId] = 'missing';
      problems.push(`${workflowId} did not run`);
    } else if (!runs.some(({ status }) => status === 'completed')) {
      workflows[workflowId] = 'missing';
      problems.push(
        `${workflowId} ran but did not complete: ${runs.map(({ status }) => status).join(', ')}`
      );
    } else {
      workflows[workflowId] = 'reached';
    }
  }
  for (const workflowId of expected.skipped ?? []) {
    if (ran.has(workflowId)) {
      workflows[workflowId] = 'unexpected';
      problems.push(`${workflowId} ran, and the journey expects it skipped`);
    } else {
      workflows[workflowId] = 'skipped';
    }
  }
  for (const workflowId of expected.failedClosed ?? []) {
    const runs = ran.get(workflowId) ?? [];
    if (runs.length > 0 && runs.every(({ status }) => status === 'failed')) {
      workflows[workflowId] = 'failed_closed';
    } else {
      workflows[workflowId] = runs.length === 0 ? 'missing' : 'unexpected';
      problems.push(`${workflowId} was expected to fail closed`);
    }
  }
  const open = trace.nodes.filter(({ status }) => !isTerminalStatus(status));
  if (open.length > 0) {
    problems.push(`runs still open: ${open.map(({ workflowId }) => workflowId).join(', ')}`);
  }
  return { workflows, problems, passed: problems.length === 0 };
};
