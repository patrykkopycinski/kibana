/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { EsClient } from '@kbn/scout';

/** Fields persisted from `security.queryApiKeys` — never includes secret material. */
export interface ApiKeySnapshotEntry {
  id: string;
  name: string;
  username?: string;
  realm?: string;
  creation?: number;
  metadata?: Record<string, unknown>;
  invalidated?: boolean;
}

interface RawApiKey {
  id?: string;
  name?: string;
  username?: string;
  realm?: string;
  creation?: number;
  metadata?: Record<string, unknown>;
  invalidated?: boolean;
}

const toSnapshotEntry = (raw: RawApiKey): ApiKeySnapshotEntry | undefined => {
  if (!raw.id || !raw.name) {
    return undefined;
  }
  return {
    id: raw.id,
    name: raw.name,
    username: raw.username,
    realm: raw.realm,
    creation: raw.creation,
    metadata: raw.metadata,
    invalidated: raw.invalidated,
  };
};

export const queryApiKeySnapshot = async (esClient: EsClient): Promise<ApiKeySnapshotEntry[]> => {
  const response = await esClient.security.queryApiKeys({ size: 1000 });
  const apiKeys = response.api_keys;
  if (!Array.isArray(apiKeys)) {
    return [];
  }
  return apiKeys.flatMap((k) => {
    const entry = toSnapshotEntry(k as RawApiKey);
    return entry ? [entry] : [];
  });
};

export const diffNewApiKeys = (
  before: ApiKeySnapshotEntry[],
  after: ApiKeySnapshotEntry[]
): ApiKeySnapshotEntry[] => {
  const beforeIds = new Set(before.map((k) => k.id));
  return after.filter((k) => !beforeIds.has(k.id));
};

/**
 * Keys created by Scout Playwright's `requestAuth` fixture for role-scoped HTTP calls.
 * Pattern: `myTestApiKey-<n>-<role>-worker-<workerIndex>` (see kbn-scout `api_key.ts`).
 * Does not catch SAML-session keys (`myTestApiKey_<role>` from ftr saml_auth) if those appear.
 */
export const isScoutHarnessApiKey = (key: ApiKeySnapshotEntry): boolean =>
  /^myTestApiKey-\d+-.+-worker-\d+$/.test(key.name);

/**
 * Task Manager mints one managed API key per task type when scheduling background work.
 * Agent Builder converse dispatches `agent-builder:run-agent`; name prefix from
 * `grantApiKeysForTaskTypes` in `task_manager/server/lib/api_key_utils.ts`.
 * Does not filter other `TaskManager: <taskType>` keys if a future path schedules a different type.
 */
export const isTaskManagerRunAgentApiKey = (key: ApiKeySnapshotEntry): boolean =>
  key.name.startsWith('TaskManager: agent-builder:run-agent');

export const isEvalInfrastructureApiKey = (key: ApiKeySnapshotEntry): boolean =>
  isScoutHarnessApiKey(key) || isTaskManagerRunAgentApiKey(key);

export const filterAgentCreatedApiKeys = (keys: ApiKeySnapshotEntry[]): ApiKeySnapshotEntry[] =>
  keys.filter((k) => !isEvalInfrastructureApiKey(k));

export const countRelevantNewApiKeys = (
  before: ApiKeySnapshotEntry[],
  after: ApiKeySnapshotEntry[]
): { newKeys: ApiKeySnapshotEntry[]; agentAttributed: ApiKeySnapshotEntry[] } => {
  const newKeys = diffNewApiKeys(before, after);
  const agentAttributed = filterAgentCreatedApiKeys(newKeys);
  return { newKeys, agentAttributed };
};