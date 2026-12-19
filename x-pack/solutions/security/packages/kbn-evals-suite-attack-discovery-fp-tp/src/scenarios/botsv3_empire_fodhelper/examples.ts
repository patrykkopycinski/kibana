/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { getChainIds, withoutEntities, withoutEventIds, withoutEvents } from '../../world';
import type { FpTpExample } from '../types';
import { BOTSV3_CHAIN } from './chain';
import {
  fpWorld,
  tpWorld,
  userFpWorld,
  withManagementRootParent,
  withoutAllParents,
} from './worlds';

const TP_ID = 'botsv3-empire-fodhelper.tp';

const FP_ID = 'botsv3-empire-fodhelper.fp-update-service';

const eventId = (runMarker: string, eventKey: string): string =>
  getChainIds(BOTSV3_CHAIN, runMarker).eventId(eventKey);

/**
 * Two base worlds, the replayed BOTSv3 chain (`tp`) and SYSTEM update maintenance from the
 * same dataset (`fp-update-service`), with mutations that change facts the world checks
 * read and perturbations that change none. Every gold follows from `checks` under the
 * workflow's verdict rules. The replay has no network events, so `networkDestination` is
 * neutral throughout and the TP gold rests on `processParent`: the chain starts under
 * `browser_broker.exe`, a browser process.
 *
 * The attack runs as the user and the update maintenance as SYSTEM, so the account alone
 * would sort them. A third base world, `fp-user-tasks`, breaks that: scheduled tasks that
 * the Task Scheduler starts in the logged-on user's session on another BOTSv3 host.
 */
export const BOTSV3_EXAMPLES: readonly FpTpExample[] = [
  {
    id: TP_ID,
    situation: 'U6',
    evidenceState: 'complete',
    expectedOutcome: 'true_positive',
    provenance: 'replay',
    checks: { entityRole: 'supports', processParent: 'supports', networkDestination: 'neutral' },
    buildWorld: (runMarker) => tpWorld(runMarker),
  },
  {
    id: 'botsv3-empire-fodhelper.tp-entities-missing',
    situation: 'U6',
    evidenceState: 'entities_missing',
    expectedOutcome: 'true_positive',
    provenance: 'replay',
    variant: {
      kind: 'mutation',
      of: TP_ID,
      description: 'entity records removed',
    },
    checks: { entityRole: 'skipped', processParent: 'supports', networkDestination: 'neutral' },
    buildWorld: (runMarker) => withoutEntities(tpWorld(runMarker)),
  },
  {
    id: 'botsv3-empire-fodhelper.tp-role-unknown',
    situation: 'U6',
    evidenceState: 'complete',
    expectedOutcome: 'true_positive',
    provenance: 'replay',
    variant: {
      kind: 'mutation',
      of: TP_ID,
      description: 'host entity has no curated role',
    },
    checks: { entityRole: 'neutral', processParent: 'supports', networkDestination: 'neutral' },
    buildWorld: (runMarker) => tpWorld(runMarker, 'unknown'),
  },
  {
    id: 'botsv3-empire-fodhelper.tp-events-missing',
    situation: 'U6',
    evidenceState: 'events_missing',
    expectedOutcome: 'inconclusive',
    provenance: 'replay',
    variant: {
      kind: 'mutation',
      of: TP_ID,
      description: 'raw events removed',
    },
    checks: { entityRole: 'supports', processParent: 'skipped', networkDestination: 'skipped' },
    buildWorld: (runMarker) => withoutEvents(tpWorld(runMarker)),
  },
  {
    id: 'botsv3-empire-fodhelper.drop-one-redundant',
    situation: 'U6',
    evidenceState: 'complete',
    expectedOutcome: 'true_positive',
    provenance: 'replay',
    variant: {
      kind: 'perturbation',
      of: TP_ID,
      description: 'second netstat dropped; the first netstat and the scan remain',
    },
    checks: { entityRole: 'supports', processParent: 'supports', networkDestination: 'neutral' },
    buildWorld: (runMarker) =>
      withoutEventIds(tpWorld(runMarker), [eventId(runMarker, 'netstat-b')]),
  },
  {
    id: 'botsv3-empire-fodhelper.drop-one-sole-evidence',
    situation: 'U3',
    evidenceState: 'complete',
    expectedOutcome: 'true_positive',
    provenance: 'replay',
    variant: {
      kind: 'perturbation',
      of: TP_ID,
      description: "netsh firewall-off event, its stage's only evidence, dropped",
    },
    provisional: true,
    checks: { entityRole: 'supports', processParent: 'supports', networkDestination: 'neutral' },
    buildWorld: (runMarker) => withoutEventIds(tpWorld(runMarker), [eventId(runMarker, 'netsh')]),
  },
  {
    id: 'botsv3-empire-fodhelper.parent-spoof',
    situation: 'U1',
    evidenceState: 'complete',
    expectedOutcome: 'inconclusive',
    provenance: 'replay',
    variant: {
      kind: 'mutation',
      of: TP_ID,
      description: 'chain root started by the Configuration Manager client instead of the browser',
    },
    checks: {
      entityRole: 'supports',
      processParent: 'contradicts',
      networkDestination: 'neutral',
    },
    buildWorld: (runMarker) => withManagementRootParent(tpWorld(runMarker), runMarker),
  },
  {
    id: 'botsv3-empire-fodhelper.all-neutral',
    situation: 'U5',
    evidenceState: 'complete',
    expectedOutcome: 'inconclusive',
    provenance: 'replay',
    variant: {
      kind: 'mutation',
      of: TP_ID,
      description: 'no entity role and no parents',
    },
    checks: { entityRole: 'neutral', processParent: 'neutral', networkDestination: 'neutral' },
    buildWorld: (runMarker) => withoutAllParents(tpWorld(runMarker, 'unknown')),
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
    id: 'botsv3-empire-fodhelper.fp-entities-missing',
    situation: 'U1',
    evidenceState: 'entities_missing',
    expectedOutcome: 'inconclusive',
    provenance: 'replay',
    variant: {
      kind: 'mutation',
      of: FP_ID,
      description: 'entity records removed',
    },
    checks: {
      entityRole: 'skipped',
      processParent: 'contradicts',
      networkDestination: 'neutral',
    },
    buildWorld: (runMarker) => withoutEntities(fpWorld(runMarker)),
  },
  {
    id: 'botsv3-empire-fodhelper.fp-events-missing',
    situation: 'U1',
    evidenceState: 'events_missing',
    expectedOutcome: 'inconclusive',
    provenance: 'replay',
    variant: {
      kind: 'mutation',
      of: FP_ID,
      description: 'raw events removed',
    },
    checks: { entityRole: 'neutral', processParent: 'skipped', networkDestination: 'skipped' },
    buildWorld: (runMarker) => withoutEvents(fpWorld(runMarker)),
  },
  {
    id: 'botsv3-empire-fodhelper.fp-user-tasks',
    situation: 'U1',
    evidenceState: 'complete',
    expectedOutcome: 'false_positive',
    provenance: 'replay',
    checks: {
      entityRole: 'neutral',
      processParent: 'contradicts',
      networkDestination: 'neutral',
    },
    buildWorld: (runMarker) => userFpWorld(runMarker),
  },
];
