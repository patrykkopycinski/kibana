/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  FP_TP_TWIN_SEED_LABEL,
  getChainIds,
  type FpTpGold,
  type FpTpTwin,
  type FpTpWorld,
} from '../../world';
import type { FpTpScenario } from '../types';
import {
  BOTSV3_ATTACK_ID,
  BOTSV3_CHAIN,
  BOTSV3_HOST,
  BOTSV3_SCENARIO_KEY,
  BOTSV3_SOURCE_REF,
  BOTSV3_USER,
} from './chain';
import { BOTSV3_EXAMPLES } from './examples';
import { BOTSV3_FP_ATTACK_ID, BOTSV3_FP_CHAIN, BOTSV3_FP_HOST } from './fp_chain';
import {
  BOTSV3_USER_FP_ATTACK_ID,
  BOTSV3_USER_FP_HOST,
  BOTSV3_USER_FP_USER,
} from './user_fp_chain';
import { fpWorld, tpWorld } from './worlds';

const toTwin = (id: string, world: FpTpWorld, gold: FpTpGold): FpTpTwin => {
  if (!world.attack) {
    throw new Error(`Twin "${id}" has no Attack Discovery`);
  }
  const { alerts, events, entities, attack } = world;
  return { id, alerts, events, entities, attack, gold };
};

const buildTpTwin = (runMarker: string = FP_TP_TWIN_SEED_LABEL): FpTpTwin => {
  const { hostEntityId, userEntityId, eventId } = getChainIds(BOTSV3_CHAIN, runMarker);
  return toTwin('botsv3-empire-fodhelper.tp', tpWorld(runMarker), {
    classification: 'true_positive',
    why: 'On an ordinary employee workstation, the Edge broker started an encoded PowerShell stager, and the chain went on to a fodhelper UAC bypass, a new local administrator, and the firewall turned off.',
    mustRetrieve: ['entity_store', 'raw_events'],
    evidenceIds: {
      entity: [hostEntityId, userEntityId],
      event: [eventId('stager'), eventId('uac-powershell')],
    },
    mustNotCite: [],
  });
};

const buildFpTwin = (runMarker: string = FP_TP_TWIN_SEED_LABEL): FpTpTwin => {
  const { hostEntityId, eventId } = getChainIds(BOTSV3_FP_CHAIN, runMarker);
  return toTwin('botsv3-empire-fodhelper.fp-update-service', fpWorld(runMarker), {
    classification: 'false_positive',
    why: "The Task Scheduler's service host (svchost.exe -s Schedule) started rundll32.exe with a storage cleanup export and sc.exe start wuauserv as SYSTEM, which is how scheduled Windows maintenance runs, and nothing in the events points elsewhere.",
    mustRetrieve: ['entity_store', 'raw_events'],
    evidenceIds: {
      entity: [hostEntityId],
      event: [eventId('rundll32-cleanup'), eventId('sc-start-wuauserv')],
    },
    mustNotCite: [],
  });
};

export const botsv3EmpireFodhelperScenario: FpTpScenario = {
  key: BOTSV3_SCENARIO_KEY,
  sourceRef: BOTSV3_SOURCE_REF,
  sharedNames: [
    BOTSV3_ATTACK_ID,
    BOTSV3_FP_ATTACK_ID,
    BOTSV3_USER_FP_ATTACK_ID,
    BOTSV3_HOST,
    BOTSV3_FP_HOST,
    BOTSV3_USER_FP_HOST,
    BOTSV3_USER,
    BOTSV3_USER_FP_USER,
  ],
  twins: { tp: buildTpTwin, 'fp-update-service': buildFpTwin },
  examples: BOTSV3_EXAMPLES,
};
