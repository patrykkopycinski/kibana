/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { LlmProxy } from '@kbn/ftr-llm-proxy';
import type { ToolingLog } from '@kbn/tooling-log';
import {
  startScriptedModel,
  type ScriptedModel,
  type StructuredAnswerPicker,
} from './scripted_model';

/** The model a journey runs on. The only difference between the Scout (L2) and the eval (L4) run. */
export type JourneyModel =
  | { kind: 'scripted'; model: ScriptedModel; pins: Record<string, string> }
  | { kind: 'real'; connectorId: string; pins: Record<string, string> };

/** L2: answers every model call from the picker, through the LLM proxy. */
export const scriptedModel = ({
  proxy,
  log,
  pickStructuredAnswer,
}: {
  proxy: LlmProxy;
  log: ToolingLog;
  pickStructuredAnswer: StructuredAnswerPicker;
}): JourneyModel => ({
  kind: 'scripted',
  model: startScriptedModel({ proxy, log, pickStructuredAnswer }),
  pins: { model: 'scripted' },
});

/** L4: the space's features are already pinned to this connector, and the model is the real one. */
export const realModel = ({
  connectorId,
  modelId,
}: {
  connectorId: string;
  modelId: string;
}): JourneyModel => ({ kind: 'real', connectorId, pins: { model: modelId, connectorId } });
