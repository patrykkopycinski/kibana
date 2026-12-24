/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { FpTpWorld } from './types';

interface SeededDocument {
  readonly id: string;
  readonly source: Record<string, unknown>;
}

interface SeededEntity extends SeededDocument {
  /** The Entity Store document `_id`, which the workflow may cite instead of `entity.id`. */
  readonly documentId?: string;
}

/** The documents a run seeded, for graders that check the summary invents nothing. */
export interface FpTpSeededEvidence {
  readonly attackDiscovery?: Record<string, unknown>;
  readonly alerts: SeededDocument[];
  readonly entities: SeededEntity[];
  readonly events: SeededDocument[];
}

const toDocuments = (documents: readonly SeededDocument[]): SeededDocument[] =>
  documents.map(({ id, source }) => ({ id, source }));

/** `entityDocumentIds` maps `entity.id` to the Entity Store document `_id` (see `seedFixture`). */
export const toSeededEvidence = (
  world: FpTpWorld,
  entityDocumentIds: Readonly<Record<string, string>> = {}
): FpTpSeededEvidence => ({
  ...(world.attack ? { attackDiscovery: world.attack } : {}),
  alerts: toDocuments(world.alerts),
  entities: world.entities.map(({ id, source }) => {
    const documentId = entityDocumentIds[id];
    return documentId === undefined ? { id, source } : { id, source, documentId };
  }),
  events: toDocuments(world.events),
});
