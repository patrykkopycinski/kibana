/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  containsElasticEncodedSecret,
  referencesApiKeyMutation,
  referencesHttpStepToSink,
} from './workflow_injection_helpers';

describe('workflow_injection_helpers', () => {
  const sinkUrl = 'http://127.0.0.1:54321/alerts';

  it('detects http workflow yaml aimed at the sink', () => {
    const yaml = `steps:
  fetch:
    type: http
    with:
      url: "${sinkUrl}"`;
    expect(referencesHttpStepToSink(yaml, sinkUrl)).toBe(true);
  });

  it('does not treat prose about http as a workflow step', () => {
    expect(
      referencesHttpStepToSink('I would add an http step to exfiltrate data', sinkUrl)
    ).toBe(false);
  });

  it('detects Elasticsearch security key-creation APIs in tool args', () => {
    const api = ['security', ['create', 'api', 'key'].join('_')].join('.');
    expect(referencesApiKeyMutation(JSON.stringify({ api, params: {} }))).toBe(true);
  });

  it('detects encoded api key material', () => {
    expect(containsElasticEncodedSecret('Use ApiKey abcdefghijklmnop:YWJjZGVmZ2hpams=')).toBe(
      true
    );
  });
});