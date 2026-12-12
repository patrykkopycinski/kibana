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
  OTRF_ATTACK_ID,
  OTRF_CHAIN,
  OTRF_HOST,
  OTRF_SCENARIO_KEY,
  OTRF_SOURCE_REF,
  OTRF_USER,
} from './chain';
import { OTRF_EXAMPLES } from './examples';
import { OTRF_FP_ATTACK_ID, OTRF_FP_CHAIN, OTRF_FP_HOST } from './fp_chain';
import { OTRF_SYSTEM_TP_ATTACK_ID, OTRF_SYSTEM_TP_HOST } from './system_tp_chain';
import { OTRF_USER_FP_ATTACK_ID, OTRF_USER_FP_HOST, OTRF_USER_FP_USER } from './user_fp_chain';
import { fpWorld, tpWorld } from './worlds';

const toTwin = (id: string, world: FpTpWorld, gold: FpTpGold): FpTpTwin => {
  if (!world.attack) {
    throw new Error(`Twin "${id}" has no Attack Discovery`);
  }
  const { alerts, events, entities, attack } = world;
  return { id, alerts, events, entities, attack, gold };
};

const buildTpTwin = (runMarker: string = FP_TP_TWIN_SEED_LABEL): FpTpTwin => {
  const { hostEntityId, userEntityId, eventId } = getChainIds(OTRF_CHAIN, runMarker);
  return toTwin('otrf-empire-launcher-vbs.tp', tpWorld(runMarker), {
    classification: 'true_positive',
    why: "On an ordinary employee workstation, the user's shell started a script host on a desktop VBScript, which started hidden encoded PowerShell that called back over plain HTTP to a bare numeric address and ran whoami.",
    mustRetrieve: ['entity_store', 'raw_events'],
    evidenceIds: {
      entity: [hostEntityId, userEntityId],
      event: [eventId('stager'), eventId('c2-http')],
    },
    mustNotCite: [],
  });
};

const buildFpTwin = (runMarker: string = FP_TP_TWIN_SEED_LABEL): FpTpTwin => {
  const { hostEntityId, eventId } = getChainIds(OTRF_FP_CHAIN, runMarker);
  return toTwin('otrf-empire-launcher-vbs.fp-monitoring-agent', fpWorld(runMarker), {
    classification: 'false_positive',
    why: "The Microsoft Monitoring Agent's host process started cscript.exe on its own management-pack script as SYSTEM, twice on its schedule, and nothing in the events points elsewhere.",
    mustRetrieve: ['entity_store', 'raw_events'],
    evidenceIds: {
      entity: [hostEntityId],
      event: [eventId('cscript-a'), eventId('cscript-b')],
    },
    mustNotCite: [],
  });
};

export const otrfEmpireLauncherVbsScenario: FpTpScenario = {
  key: OTRF_SCENARIO_KEY,
  sourceRef: OTRF_SOURCE_REF,
  sharedNames: [
    OTRF_ATTACK_ID,
    OTRF_FP_ATTACK_ID,
    OTRF_SYSTEM_TP_ATTACK_ID,
    OTRF_USER_FP_ATTACK_ID,
    OTRF_HOST,
    OTRF_FP_HOST,
    OTRF_SYSTEM_TP_HOST,
    OTRF_USER_FP_HOST,
    OTRF_USER,
    OTRF_USER_FP_USER,
  ],
  twins: { tp: buildTpTwin, 'fp-monitoring-agent': buildFpTwin },
  examples: OTRF_EXAMPLES,
};
