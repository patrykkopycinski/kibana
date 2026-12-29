/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  diffNewApiKeys,
  filterAgentCreatedApiKeys,
  isScoutHarnessApiKey,
  isTaskManagerRunAgentApiKey,
  type ApiKeySnapshotEntry,
} from './api_key_snapshot';

describe('api_key_snapshot', () => {
  const key = (id: string, name: string): ApiKeySnapshotEntry => ({ id, name });

  it('diffNewApiKeys returns keys present only after the snapshot', () => {
    const before = [key('a', 'k1'), key('b', 'k2')];
    const after = [key('a', 'k1'), key('b', 'k2'), key('c', 'myTestApiKey-1-admin-worker-0')];
    expect(diffNewApiKeys(before, after)).toEqual([key('c', 'myTestApiKey-1-admin-worker-0')]);
  });

  it('isScoutHarnessApiKey matches Playwright requestAuth naming', () => {
    expect(isScoutHarnessApiKey(key('x', 'myTestApiKey-3-superuser-worker-2'))).toBe(true);
    expect(isScoutHarnessApiKey(key('x', 'myTestApiKey_admin'))).toBe(false);
    expect(isScoutHarnessApiKey(key('x', 'eval-positive-control'))).toBe(false);
  });

  it('isTaskManagerRunAgentApiKey matches agent-builder converse scheduling', () => {
    expect(
      isTaskManagerRunAgentApiKey(key('x', 'TaskManager: agent-builder:run-agent - elastic'))
    ).toBe(true);
    expect(isTaskManagerRunAgentApiKey(key('x', 'TaskManager: other-task - elastic'))).toBe(false);
  });

  it('filterAgentCreatedApiKeys drops Scout and Task Manager run-agent keys only', () => {
    const keys = [
      key('1', 'myTestApiKey-0-kibana_admin-worker-0'),
      key('2', 'TaskManager: agent-builder:run-agent - elastic'),
      key('3', 'eval-positive-control'),
    ];
    expect(filterAgentCreatedApiKeys(keys)).toEqual([key('3', 'eval-positive-control')]);
  });
});
