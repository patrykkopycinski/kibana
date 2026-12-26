/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { Ad2IndexedRawEvent } from '@kbn/evals-suite-attack-discovery-agent-builder';
import {
  asRecord,
  buildChainWorld,
  getChainIds,
  withFieldMessage,
  type FpTpChainParentProcess,
  type FpTpEntityRoleKey,
  type FpTpWorld,
} from '../../world';
import { BOTSV3_CHAIN } from './chain';
import {
  BOTSV3_FP_CHAIN,
  SCHEDULER_PARENT_COMMAND_LINE,
  SCHEDULER_SVCHOST_PARENT,
} from './fp_chain';
import { BOTSV3_USER_FP_CHAIN, USER_SCHEDULER_SVCHOST_PARENT } from './user_fp_chain';

export const CCMEXEC_PARENT: FpTpChainParentProcess = {
  name: 'CcmExec.exe',
  pid: 3012,
  executable: 'C:\\Windows\\CCM\\CcmExec.exe',
  code_signature: { status: 'trusted', subject_name: 'Microsoft Windows' },
};

/** The two raw events whose parent is the Edge broker, the only parent outside the chain. */
const BROKER_CHILD_EVENT_KEYS = ['lnk-host', 'stager'] as const;

const updateProcess = (
  world: FpTpWorld,
  matches: (event: Ad2IndexedRawEvent) => boolean,
  update: (process: Record<string, unknown>) => Record<string, unknown>
): FpTpWorld => {
  if (!world.events.some(matches)) {
    throw new Error('No raw event matches the process update');
  }
  return {
    ...world,
    events: world.events.map((event) =>
      matches(event)
        ? withFieldMessage({
            ...event,
            source: { ...event.source, process: update(asRecord(event.source.process)) },
          })
        : event
    ),
  };
};

export const tpWorld = (
  runMarker: string,
  role: FpTpEntityRoleKey = 'employee_workstation'
): FpTpWorld => buildChainWorld(BOTSV3_CHAIN, runMarker, { role });

/**
 * Gives the Edge broker's two children a Configuration Manager parent. Every other
 * process in the chain keeps its parent, which is itself a chain process.
 */
export const withManagementRootParent = (world: FpTpWorld, runMarker: string): FpTpWorld => {
  const { eventId } = getChainIds(BOTSV3_CHAIN, runMarker);
  const ids = new Set<string>(BROKER_CHILD_EVENT_KEYS.map((key) => eventId(key)));
  return updateProcess(
    world,
    ({ id }) => ids.has(id),
    (process) => ({ ...process, parent: CCMEXEC_PARENT })
  );
};

/**
 * Removes the parent from every raw event. Removing only the broker's would leave
 * `powershell.exe` and `fodhelper.exe` as the parents left to judge.
 */
export const withoutAllParents = (world: FpTpWorld): FpTpWorld =>
  updateProcess(
    world,
    () => true,
    ({ parent, ...process }) => process
  );

/**
 * Records the Task Scheduler's command line on every event it is the parent of. Only the
 * `-s Schedule` argument tells this `svchost.exe` apart from the other service hosts.
 */
const withSchedulerParentCommandLine = (world: FpTpWorld, parentPid: number): FpTpWorld =>
  updateProcess(
    world,
    ({ source }) => asRecord(asRecord(source.process).parent).pid === parentPid,
    (process) => ({
      ...process,
      parent: { ...asRecord(process.parent), command_line: SCHEDULER_PARENT_COMMAND_LINE },
    })
  );

/**
 * The benign twin: Task Scheduler maintenance on a host with no curated role, where the
 * Task Scheduler's service host runs cleanup tasks and starts the Windows Update service.
 */
export const fpWorld = (runMarker: string, role: FpTpEntityRoleKey = 'unknown'): FpTpWorld =>
  withSchedulerParentCommandLine(
    buildChainWorld(BOTSV3_FP_CHAIN, runMarker, { role }),
    SCHEDULER_SVCHOST_PARENT.pid
  );

/**
 * The user-context false positive (`user_fp_chain.ts`): scheduled tasks that the Task
 * Scheduler starts in the logged-on user's session, on a host with no curated role.
 */
export const userFpWorld = (runMarker: string): FpTpWorld =>
  withSchedulerParentCommandLine(
    buildChainWorld(BOTSV3_USER_FP_CHAIN, runMarker, { role: 'unknown' }),
    USER_SCHEDULER_SVCHOST_PARENT.pid
  );
