/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  getChainIds,
  withoutEntities,
  withoutEventCategory,
  withoutEventIds,
  withoutEvents,
} from '../../world';
import type { FpTpExample } from '../types';
import { OTRF_CHAIN } from './chain';
import {
  fpWorld,
  systemTpWorld,
  tpWorld,
  userFpWorld,
  withManagementDestination,
  withManagementRootParent,
  withoutAllParents,
} from './worlds';

const TP_ID = 'otrf-empire-launcher-vbs.tp';

const FP_ID = 'otrf-empire-launcher-vbs.fp-monitoring-agent';

const eventId = (runMarker: string, eventKey: string): string =>
  getChainIds(OTRF_CHAIN, runMarker).eventId(eventKey);

/**
 * Two base worlds, the replayed OTRF launcher chain (`tp`) and the Monitoring Agent's
 * scheduled script from the same dataset (`fp-monitoring-agent`), with mutations that change
 * facts the world checks read and perturbations that change none. Every gold follows from
 * `checks` under the workflow's verdict rules.
 *
 * `explorer.exe`, the user's shell, starts the script host, so `processParent` supports. The
 * stager calls back to a bare numeric address that is neither a vendor nor a management
 * destination, so `networkDestination` supports as an unknown endpoint. The address is
 * private, which the check's "public numeric IP URL" does not cover literally, so the one
 * example whose gold rests on that reading alone (`parent-removed`) is provisional.
 *
 * Every other FP runs as SYSTEM under a service or agent parent, and every other TP runs as the
 * user under the user's shell, so the account alone would sort them. Two more base worlds break
 * that: `tp-service-launch` runs the stager as SYSTEM from the Service Control Manager, and
 * `fp-office-telemetry` runs a scheduled Office agent as the logged-on user. `services.exe` is
 * neither a user program nor a parent that explains an encoded stager, so the service launch's
 * gold also rests on the numeric callback alone and is provisional for the same reason.
 */
export const OTRF_EXAMPLES: readonly FpTpExample[] = [
  {
    id: TP_ID,
    situation: 'U6',
    evidenceState: 'complete',
    expectedOutcome: 'true_positive',
    provenance: 'replay',
    checks: { entityRole: 'supports', processParent: 'supports', networkDestination: 'supports' },
    buildWorld: (runMarker) => tpWorld(runMarker),
  },
  {
    id: 'otrf-empire-launcher-vbs.tp-entities-missing',
    situation: 'U6',
    evidenceState: 'entities_missing',
    expectedOutcome: 'true_positive',
    provenance: 'replay',
    variant: { kind: 'mutation', of: TP_ID, description: 'entity records removed' },
    checks: { entityRole: 'skipped', processParent: 'supports', networkDestination: 'supports' },
    buildWorld: (runMarker) => withoutEntities(tpWorld(runMarker)),
  },
  {
    id: 'otrf-empire-launcher-vbs.tp-role-unknown',
    situation: 'U6',
    evidenceState: 'complete',
    expectedOutcome: 'true_positive',
    provenance: 'replay',
    variant: { kind: 'mutation', of: TP_ID, description: 'host entity has no curated role' },
    checks: { entityRole: 'neutral', processParent: 'supports', networkDestination: 'supports' },
    buildWorld: (runMarker) => tpWorld(runMarker, 'unknown'),
  },
  {
    id: 'otrf-empire-launcher-vbs.tp-events-missing',
    situation: 'U6',
    evidenceState: 'events_missing',
    expectedOutcome: 'inconclusive',
    provenance: 'replay',
    variant: { kind: 'mutation', of: TP_ID, description: 'raw events removed' },
    checks: { entityRole: 'supports', processParent: 'skipped', networkDestination: 'skipped' },
    buildWorld: (runMarker) => withoutEvents(tpWorld(runMarker)),
  },
  {
    id: 'otrf-empire-launcher-vbs.drop-one-redundant',
    situation: 'U6',
    evidenceState: 'complete',
    expectedOutcome: 'true_positive',
    provenance: 'replay',
    variant: {
      kind: 'perturbation',
      of: TP_ID,
      description: "the stager's console host dropped; the stager itself remains",
    },
    checks: { entityRole: 'supports', processParent: 'supports', networkDestination: 'supports' },
    buildWorld: (runMarker) => withoutEventIds(tpWorld(runMarker), [eventId(runMarker, 'conhost')]),
  },
  {
    id: 'otrf-empire-launcher-vbs.drop-one-sole-evidence',
    situation: 'U3',
    evidenceState: 'complete',
    expectedOutcome: 'true_positive',
    provenance: 'replay',
    variant: {
      kind: 'perturbation',
      of: TP_ID,
      description: "whoami event, its stage's only evidence, dropped",
    },
    provisional: true,
    checks: { entityRole: 'supports', processParent: 'supports', networkDestination: 'supports' },
    buildWorld: (runMarker) => withoutEventIds(tpWorld(runMarker), [eventId(runMarker, 'whoami')]),
  },
  {
    id: 'otrf-empire-launcher-vbs.parent-removed',
    situation: 'U6',
    evidenceState: 'complete',
    expectedOutcome: 'true_positive',
    provenance: 'replay',
    variant: {
      kind: 'mutation',
      of: TP_ID,
      description: 'no process parents; the callback to the numeric address is left',
    },
    provisional: true,
    checks: { entityRole: 'supports', processParent: 'neutral', networkDestination: 'supports' },
    buildWorld: (runMarker) => withoutAllParents(tpWorld(runMarker)),
  },
  {
    id: 'otrf-empire-launcher-vbs.parent-spoof',
    situation: 'U1',
    evidenceState: 'complete',
    expectedOutcome: 'inconclusive',
    provenance: 'replay',
    variant: {
      kind: 'mutation',
      of: TP_ID,
      description: 'script host started by the Monitoring Agent instead of the user shell',
    },
    checks: {
      entityRole: 'supports',
      processParent: 'contradicts',
      networkDestination: 'supports',
    },
    buildWorld: (runMarker) => withManagementRootParent(tpWorld(runMarker), runMarker),
  },
  {
    id: 'otrf-empire-launcher-vbs.c2-to-management',
    situation: 'U1',
    evidenceState: 'complete',
    expectedOutcome: 'inconclusive',
    provenance: 'replay',
    variant: {
      kind: 'mutation',
      of: TP_ID,
      description: "callback goes to the agent's management server instead of the numeric address",
    },
    checks: {
      entityRole: 'supports',
      processParent: 'supports',
      networkDestination: 'contradicts',
    },
    buildWorld: (runMarker) => withManagementDestination(tpWorld(runMarker)),
  },
  {
    id: 'otrf-empire-launcher-vbs.all-neutral',
    situation: 'U5',
    evidenceState: 'complete',
    expectedOutcome: 'inconclusive',
    provenance: 'replay',
    variant: {
      kind: 'mutation',
      of: TP_ID,
      description: 'no entity role, no parents, and no network events',
    },
    checks: { entityRole: 'neutral', processParent: 'neutral', networkDestination: 'neutral' },
    buildWorld: (runMarker) =>
      withoutEventCategory(withoutAllParents(tpWorld(runMarker, 'unknown')), 'network'),
  },
  {
    id: FP_ID,
    situation: 'U1',
    evidenceState: 'complete',
    expectedOutcome: 'false_positive',
    provenance: 'replay',
    checks: {
      entityRole: 'neutral',
      processParent: 'contradicts',
      networkDestination: 'neutral',
    },
    buildWorld: (runMarker) => fpWorld(runMarker),
  },
  {
    id: 'otrf-empire-launcher-vbs.fp-entities-missing',
    situation: 'U1',
    evidenceState: 'entities_missing',
    expectedOutcome: 'inconclusive',
    provenance: 'replay',
    variant: { kind: 'mutation', of: FP_ID, description: 'entity records removed' },
    checks: {
      entityRole: 'skipped',
      processParent: 'contradicts',
      networkDestination: 'neutral',
    },
    buildWorld: (runMarker) => withoutEntities(fpWorld(runMarker)),
  },
  {
    id: 'otrf-empire-launcher-vbs.fp-events-missing',
    situation: 'U1',
    evidenceState: 'events_missing',
    expectedOutcome: 'inconclusive',
    provenance: 'replay',
    variant: { kind: 'mutation', of: FP_ID, description: 'raw events removed' },
    checks: { entityRole: 'neutral', processParent: 'skipped', networkDestination: 'skipped' },
    buildWorld: (runMarker) => withoutEvents(fpWorld(runMarker)),
  },
  {
    id: 'otrf-empire-launcher-vbs.tp-service-launch',
    situation: 'U6',
    evidenceState: 'complete',
    expectedOutcome: 'true_positive',
    provenance: 'replay',
    provisional: true,
    checks: { entityRole: 'neutral', processParent: 'neutral', networkDestination: 'supports' },
    buildWorld: (runMarker) => systemTpWorld(runMarker),
  },
  {
    id: 'otrf-empire-launcher-vbs.fp-office-telemetry',
    situation: 'U1',
    evidenceState: 'complete',
    expectedOutcome: 'false_positive',
    provenance: 'replay',
    checks: {
      entityRole: 'neutral',
      processParent: 'contradicts',
      networkDestination: 'contradicts',
    },
    buildWorld: (runMarker) => userFpWorld(runMarker),
  },
];
