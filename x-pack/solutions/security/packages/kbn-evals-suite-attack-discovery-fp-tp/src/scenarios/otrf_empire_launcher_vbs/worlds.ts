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
  type FpTpChainDestination,
  type FpTpEntityRoleKey,
  type FpTpWorld,
} from '../../world';
import { OTRF_C2_IP, OTRF_CHAIN } from './chain';
import { MONITORING_HOST_PARENT, OTRF_FP_CHAIN } from './fp_chain';
import { OTRF_SYSTEM_TP_CHAIN } from './system_tp_chain';
import { OTRF_USER_FP_CHAIN, SCHEDULE_PARENT, SCHEDULE_PARENT_COMMAND_LINE } from './user_fp_chain';

/** The Operations Manager management server the agent reports to, for `c2-to-management`. */
export const MANAGEMENT_SERVER_DESTINATION: FpTpChainDestination = {
  domain: 'scom-ms-01.corp.local',
  ip: '10.20.0.15',
  port: 5723,
};

const updateEvents = (
  world: FpTpWorld,
  matches: (event: Ad2IndexedRawEvent) => boolean,
  update: (source: Record<string, unknown>) => Record<string, unknown>
): FpTpWorld => {
  if (!world.events.some(matches)) {
    throw new Error('No raw event matches the update');
  }
  return {
    ...world,
    events: world.events.map((event) =>
      matches(event) ? withFieldMessage({ ...event, source: update(event.source) }) : event
    ),
  };
};

const isNetworkEvent = ({ source }: Ad2IndexedRawEvent): boolean => {
  const categories = asRecord(source.event).category;
  return Array.isArray(categories) && categories.includes('network');
};

/**
 * The chain builder marks every connection as TLS. The stager's callback is plain HTTP on
 * port 80, as the source's Sysmon event and the decoded stager show.
 */
const withPlainHttp = (world: FpTpWorld): FpTpWorld =>
  updateEvents(world, isNetworkEvent, (source) => ({
    ...source,
    network: { ...asRecord(source.network), protocol: 'http' },
  }));

export const tpWorld = (
  runMarker: string,
  role: FpTpEntityRoleKey = 'employee_workstation'
): FpTpWorld => withPlainHttp(buildChainWorld(OTRF_CHAIN, runMarker, { role }));

/** Starts `wscript.exe` from the Monitoring Agent host process instead of the user's shell. */
export const withManagementRootParent = (world: FpTpWorld, runMarker: string): FpTpWorld => {
  const wscriptId = getChainIds(OTRF_CHAIN, runMarker).eventId('wscript');
  return updateEvents(
    world,
    ({ id }) => id === wscriptId,
    (source) => ({
      ...source,
      process: { ...asRecord(source.process), parent: MONITORING_HOST_PARENT },
    })
  );
};

/** Removes the parent from every raw event, so no process parent is left to judge. */
export const withoutAllParents = (world: FpTpWorld): FpTpWorld =>
  updateEvents(
    world,
    () => true,
    (source) => {
      const { parent: _parent, ...process } = asRecord(source.process);
      return { ...source, process };
    }
  );

/** Points the stager's callback at the agent's management server instead of the numeric address. */
export const withManagementDestination = (world: FpTpWorld): FpTpWorld =>
  updateEvents(
    world,
    ({ source }) => asRecord(source.destination).ip === OTRF_C2_IP,
    (source) => ({ ...source, destination: MANAGEMENT_SERVER_DESTINATION })
  );

/**
 * The benign twin: the Microsoft Monitoring Agent running its knowledge-discovery script
 * as SYSTEM on a host with no curated role.
 */
export const fpWorld = (runMarker: string, role: FpTpEntityRoleKey = 'unknown'): FpTpWorld =>
  buildChainWorld(OTRF_FP_CHAIN, runMarker, { role });

/**
 * A true attack that runs as SYSTEM: the Service Control Manager starts the encoded stager
 * through `cmd.exe`, and the stager calls back over plain HTTP to the numeric address. The
 * host has no curated role, like the benign twin's.
 */
export const systemTpWorld = (runMarker: string): FpTpWorld =>
  withPlainHttp(buildChainWorld(OTRF_SYSTEM_TP_CHAIN, runMarker, { role: 'unknown' }));

/**
 * The chain builder renders a parent's name, pid and executable only. `svchost.exe` hosts many
 * services, so the Task Scheduler parent also carries the command line that names it.
 */
const withScheduleParentCommandLine = (world: FpTpWorld): FpTpWorld =>
  updateEvents(
    world,
    ({ source }) => asRecord(asRecord(source.process).parent).pid === SCHEDULE_PARENT.pid,
    (source) => {
      const process = asRecord(source.process);
      return {
        ...source,
        process: {
          ...process,
          parent: { ...asRecord(process.parent), command_line: SCHEDULE_PARENT_COMMAND_LINE },
        },
      };
    }
  );

/**
 * A false positive that runs in user context: the Task Scheduler starts the Office telemetry
 * agent as the logged-on user, and it uploads to an Office endpoint. The host has no curated role.
 */
export const userFpWorld = (runMarker: string): FpTpWorld =>
  withScheduleParentCommandLine(
    buildChainWorld(OTRF_USER_FP_CHAIN, runMarker, { role: 'unknown' })
  );
