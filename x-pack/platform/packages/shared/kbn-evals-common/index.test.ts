/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { GetTraceResponse, summarizeTraceSpans } from '.';

describe('kbn-evals-common public surface', () => {
  it('re-exports the trace summary helper and its response schema', () => {
    expect(typeof summarizeTraceSpans).toBe('function');
    expect(GetTraceResponse.safeParse({ trace_id: 't', total_spans: 0, spans: [] }).success).toBe(
      true
    );
  });

  it('returns undefined for a trace without spans, so an empty trail is never "no tools"', () => {
    const response = GetTraceResponse.parse({ trace_id: 't', total_spans: 0, spans: [] });

    expect(summarizeTraceSpans(response, 'openai-gpt-oss-120b')).toBeUndefined();
  });
});
