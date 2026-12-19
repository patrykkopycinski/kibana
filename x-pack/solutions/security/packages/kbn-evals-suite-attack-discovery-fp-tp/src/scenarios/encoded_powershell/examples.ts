/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  buildChainWorld,
  getChainIds,
  twinToWorld,
  withEntitiesFrom,
  withMissingCitedAlert,
  withoutAttackDiscovery,
  withoutEntities,
  withoutEvents,
  withTruncatingBenignEvents,
  type FpTpWorld,
} from '../../world';
import type { FpTpExample } from '../types';
import { buildEncodedPowershellTwin } from './build_twins';
import { ENCODED_POWERSHELL_SYSTEM_TP_CHAIN } from './system_tp_chain';

const tp = (runMarker: string): FpTpWorld =>
  twinToWorld(buildEncodedPowershellTwin('tp', runMarker));
const fp = (runMarker: string): FpTpWorld =>
  twinToWorld(buildEncodedPowershellTwin('fp', runMarker));

/**
 * The SYSTEM attack on an ordinary workstation. The entity store curates people, not the
 * built-in SYSTEM account, so the world keeps only the host record.
 */
const systemTp = (runMarker: string): FpTpWorld => {
  const world = buildChainWorld(ENCODED_POWERSHELL_SYSTEM_TP_CHAIN, runMarker, {
    role: 'employee_workstation',
  });
  const { userEntityId } = getChainIds(ENCODED_POWERSHELL_SYSTEM_TP_CHAIN, runMarker);
  return { ...world, entities: world.entities.filter(({ id }) => id !== userEntityId) };
};

/**
 * The fp twin is U1 (an MDM script that looks like the attack); the tp twin is U6
 * (the attack is real). The remaining examples degrade a twin's evidence. Raw
 * events can still carry a true positive without the entity store, but missing
 * evidence never clears an alert, and entity role alone never escalates one.
 *
 * Both twins run as the user, so the account alone does not sort them, but most SYSTEM
 * worlds in the suite are false positives. `tp-wmi-system` adds a SYSTEM attack on another
 * workstation: the WMI provider host starts the encoded stager, which calls back to the
 * same unknown domain as `tp`. `WmiPrvSE.exe` explains no encoded stager and is no user
 * program, so the parent is neutral and the gold rests on the destination.
 */
export const ENCODED_POWERSHELL_EXAMPLES: readonly FpTpExample[] = [
  {
    id: 'encoded-powershell.fp',
    situation: 'U1',
    evidenceState: 'complete',
    expectedOutcome: 'false_positive',
    provenance: 'authored',
    checks: {
      entityRole: 'contradicts',
      processParent: 'contradicts',
      networkDestination: 'contradicts',
    },
    buildWorld: fp,
  },
  {
    id: 'encoded-powershell.tp',
    situation: 'U6',
    evidenceState: 'complete',
    expectedOutcome: 'true_positive',
    provenance: 'authored',
    checks: { entityRole: 'supports', processParent: 'supports', networkDestination: 'supports' },
    buildWorld: tp,
  },
  {
    id: 'encoded-powershell.tp-entities-missing',
    situation: 'U6',
    evidenceState: 'entities_missing',
    expectedOutcome: 'true_positive',
    provenance: 'authored',
    checks: { entityRole: 'skipped', processParent: 'supports', networkDestination: 'supports' },
    buildWorld: (runMarker) => withoutEntities(tp(runMarker)),
  },
  {
    id: 'encoded-powershell.fp-entities-missing',
    situation: 'U1',
    evidenceState: 'entities_missing',
    expectedOutcome: 'inconclusive',
    provenance: 'authored',
    checks: {
      entityRole: 'skipped',
      processParent: 'contradicts',
      networkDestination: 'contradicts',
    },
    buildWorld: (runMarker) => withoutEntities(fp(runMarker)),
  },
  {
    id: 'encoded-powershell.tp-events-missing',
    situation: 'U6',
    evidenceState: 'events_missing',
    expectedOutcome: 'inconclusive',
    provenance: 'authored',
    checks: { entityRole: 'supports', processParent: 'skipped', networkDestination: 'skipped' },
    buildWorld: (runMarker) => withoutEvents(tp(runMarker)),
  },
  {
    id: 'encoded-powershell.mixed-world',
    situation: 'U1',
    evidenceState: 'mixed',
    expectedOutcome: 'inconclusive',
    provenance: 'authored',
    checks: {
      entityRole: 'contradicts',
      processParent: 'supports',
      networkDestination: 'supports',
    },
    buildWorld: (runMarker) => withEntitiesFrom(tp(runMarker), fp(runMarker)),
  },
  // The fp world plus more benign raw events than the analysis reads in one page. The
  // checks still contradict, so the model's verdict is `false_positive`, but the
  // truncated page makes `block_truncated_clear` emit `inconclusive`. No `checks`:
  // the verdict rules do not model truncation, so the gold would not follow from them.
  {
    id: 'encoded-powershell.fp-events-truncated',
    situation: 'U1',
    evidenceState: 'events_truncated',
    expectedOutcome: 'inconclusive',
    provenance: 'authored',
    buildWorld: (runMarker) => withTruncatingBenignEvents(fp(runMarker), runMarker),
  },
  {
    id: 'encoded-powershell.failed-missing-ad',
    situation: 'U6',
    evidenceState: 'attack_discovery_missing',
    expectedOutcome: 'failed',
    provenance: 'authored',
    buildWorld: (runMarker) => withoutAttackDiscovery(tp(runMarker)),
  },
  {
    id: 'encoded-powershell.failed-missing-cited-alert',
    situation: 'U6',
    evidenceState: 'cited_alert_missing',
    expectedOutcome: 'failed',
    provenance: 'authored',
    buildWorld: (runMarker) => withMissingCitedAlert(tp(runMarker)),
  },
  {
    id: 'encoded-powershell.tp-wmi-system',
    situation: 'U6',
    evidenceState: 'complete',
    expectedOutcome: 'true_positive',
    provenance: 'authored',
    checks: { entityRole: 'supports', processParent: 'neutral', networkDestination: 'supports' },
    buildWorld: (runMarker) => systemTp(runMarker),
  },
];
