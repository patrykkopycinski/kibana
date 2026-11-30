/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { GetTraceResponse } from './schemas';
import { summarizeTraceSpans } from './summarize_trace_spans';

const SUBJECT = 'openai-gpt-oss-120b';
const HELPER = 'google-gemini-3.5-flash-lite';

const BASE_TIME = Date.parse('2026-09-05T19:30:58.391Z');

const span = (
  name: string,
  id: string,
  startOffsetMs: number,
  attributes: Record<string, unknown> = {}
) => ({
  name,
  span_id: id,
  parent_span_id: 'root',
  start_time: new Date(BASE_TIME + startOffsetMs).toISOString(),
  duration_ms: 10,
  attributes,
});

const output = (finishReason: string, parts: unknown[]) => ({
  'gen_ai.output.messages': JSON.stringify([
    { role: 'assistant', finish_reason: finishReason, parts },
  ]),
});

const text = (content: string) => ({ type: 'text', content });
const toolCall = { type: 'tool_call', id: 'call-1', name: 'platform.core.search', arguments: {} };

const trace = (spans: ReturnType<typeof span>[]): GetTraceResponse =>
  ({
    trace_id: 't',
    total_spans: spans.length,
    duration_ms: 100,
    spans: [
      { ...span('invoke_agent Elastic AI Agent', 'root', 0), parent_span_id: undefined },
      ...spans,
    ],
  } as unknown as GetTraceResponse);

describe('summarizeTraceSpans answer extraction', () => {
  it('keeps whitespace-only text parts so joined words stay apart', () => {
    const summary = summarizeTraceSpans(
      trace([
        span(`chat ${SUBJECT}`, 'a', 10, output('stop', [text('Hello'), text(' '), text('world')])),
      ]),
      SUBJECT
    );

    expect(summary?.answer).toBe('Hello world');
  });

  it('picks the subject stop span over a later helper stop span', () => {
    const summary = summarizeTraceSpans(
      trace([
        span(`chat ${SUBJECT}`, 'a', 10, output('tool_calls', [toolCall])),
        span(`chat ${SUBJECT}`, 'b', 20, output('stop', [text('the real answer')])),
        span(`chat ${HELPER}`, 'c', 30, output('stop', [text('{"title":"helper"}')])),
      ]),
      SUBJECT
    );
    expect(summary?.answer).toBe('the real answer');
    expect(summary?.subjectChatSpans).toBe(2);
  });

  it('takes the last subject stop span by start time regardless of array order', () => {
    const summary = summarizeTraceSpans(
      trace([
        span(`chat ${SUBJECT}`, 'late', 50, output('stop', [text('final')])),
        span(`chat ${SUBJECT}`, 'early', 10, output('stop', [text('draft')])),
      ]),
      SUBJECT
    );
    expect(summary?.answer).toBe('final');
  });

  it('never lets a span with an unparseable start time override the final answer', () => {
    const summary = summarizeTraceSpans(
      trace([
        {
          ...span(`chat ${SUBJECT}`, 'broken', 0, output('stop', [text('draft')])),
          start_time: '',
        },
        span(`chat ${SUBJECT}`, 'b', 20, output('stop', [text('final')])),
        span(`chat ${SUBJECT}`, 'a', 10, output('stop', [text('earlier')])),
      ]),
      SUBJECT
    );
    expect(summary?.answer).toBe('final');
  });

  it('leaves answer undefined when the subject only ended on tool calls', () => {
    const summary = summarizeTraceSpans(
      trace([span(`chat ${SUBJECT}`, 'a', 10, output('tool_calls', [toolCall]))]),
      SUBJECT
    );
    expect(summary?.answer).toBeUndefined();
    expect(summary?.subjectChatSpans).toBe(1);
  });

  it('keeps only the text parts of a mixed text + tool_call message', () => {
    const summary = summarizeTraceSpans(
      trace([
        span(
          `chat ${SUBJECT}`,
          'a',
          10,
          output('stop', [text('part one '), toolCall, text('part two')])
        ),
      ]),
      SUBJECT
    );
    expect(summary?.answer).toBe('part one part two');
  });

  it('leaves answer undefined for malformed output JSON without throwing', () => {
    const summary = summarizeTraceSpans(
      trace([
        span(`chat ${SUBJECT}`, 'a', 10, { 'gen_ai.output.messages': '[{"role":"assistant",' }),
        span(`chat ${SUBJECT}`, 'b', 20, { 'gen_ai.output.messages': '{"not":"an array"}' }),
        span(`chat ${SUBJECT}`, 'c', 30, { 'gen_ai.output.messages': 42 }),
      ]),
      SUBJECT
    );
    expect(summary?.answer).toBeUndefined();
  });

  it('leaves answer undefined when the last subject stop span has malformed text parts', () => {
    // Readable as a stop message, so it is known to be the final turn; that its text parts are not
    // an array, or not text, only means it said nothing readable. It still ends the earlier text.
    const malformed: Array<Record<string, unknown>> = [
      { role: 'assistant', finish_reason: 'stop', parts: 'not an array' },
      { role: 'assistant', finish_reason: 'stop', parts: 42 },
      { role: 'assistant', finish_reason: 'stop', parts: [{ type: 'tool_call', content: 'x' }] },
      { role: 'assistant', finish_reason: 'stop', parts: [{ type: 'text', content: 7 }] },
    ];
    for (const message of malformed) {
      const summary = summarizeTraceSpans(
        trace([
          span(`chat ${SUBJECT}`, 'a', 10, output('stop', [text('the draft')])),
          span(`chat ${SUBJECT}`, 'b', 20, {
            'gen_ai.output.messages': JSON.stringify([message]),
          }),
        ]),
        SUBJECT
      );
      expect(summary?.answer).toBeUndefined();
      expect(summary?.subjectChatSpans).toBe(2);
    }
  });

  it('keeps the last stop answer when a later subject span has no output to read', () => {
    // A span whose output is absent, not a string or not JSON is not known to be a stop span: it
    // may be a tool call whose output was not captured, or a span that carries usage only. It
    // leaves the answer as it was, as a readable tool-call turn does.
    const answer = span(`chat ${SUBJECT}`, 'a', 10, output('stop', [text('the answer')]));
    const later: Array<Record<string, unknown>> = [
      {},
      { 'gen_ai.usage.output_tokens': '5' },
      { 'gen_ai.output.messages': 42 },
      { 'gen_ai.output.messages': '[{"role":"assistant",' },
    ];
    for (const attributes of later) {
      const summary = summarizeTraceSpans(
        trace([answer, span(`chat ${SUBJECT}`, 'b', 20, attributes)]),
        SUBJECT
      );
      expect(summary?.answer).toBe('the answer');
      expect(summary?.subjectChatSpans).toBe(2);
    }
  });

  it('leaves answer undefined when the last subject stop span is readable but says nothing', () => {
    // Only a span known to have ended with `stop` can say the earlier text was a draft: a readable
    // stop message with no text parts does, and an unreadable output is not known to be one.
    const draft = span(`chat ${SUBJECT}`, 'a', 10, output('stop', [text('the draft')]));
    const summary = summarizeTraceSpans(
      trace([draft, span(`chat ${SUBJECT}`, 'b', 20, output('stop', []))]),
      SUBJECT
    );
    expect(summary?.answer).toBeUndefined();
  });

  it('does not fall back to helper or other-model spans when no span matches the subject', () => {
    const summary = summarizeTraceSpans(
      trace([span(`chat ${HELPER}`, 'a', 10, output('stop', [text('helper text')]))]),
      SUBJECT
    );
    expect(summary?.answer).toBeUndefined();
    expect(summary?.subjectChatSpans).toBe(0);
  });

  it('leaves answer undefined when no subject model id is supplied', () => {
    const summary = summarizeTraceSpans(
      trace([span(`chat ${SUBJECT}`, 'a', 10, output('stop', [text('text')]))])
    );
    expect(summary?.answer).toBeUndefined();
    expect(summary?.subjectChatSpans).toBeUndefined();
  });

  it('does not match a subject id that is only a prefix of the span model name', () => {
    const summary = summarizeTraceSpans(
      trace([span(`chat ${SUBJECT}-preview`, 'a', 10, output('stop', [text('other model')]))]),
      SUBJECT
    );
    expect(summary?.answer).toBeUndefined();
  });

  it.each([
    ['eis-openai-gpt-oss-120b', 'openai-gpt-oss-120b'],
    ['eis-anthropic-claude-4-6-opus', 'anthropic-claude-4.6-opus'],
    ['eis-google-gemini-3-1-pro', 'google-gemini-3.1-pro'],
    ['anthropic-claude-4.6-opus', 'anthropic-claude-4.6-opus'],
  ])('matches EIS-style subject id %s to span model %s', (subject, spanModel) => {
    const summary = summarizeTraceSpans(
      trace([span(`chat ${spanModel}`, 'a', 10, output('stop', [text('eis answer')]))]),
      subject
    );
    expect(summary?.answer).toBe('eis answer');
  });

  it('does not equate different models after normalization', () => {
    const summary = summarizeTraceSpans(
      trace([span('chat anthropic-claude-4.5-opus', 'a', 10, output('stop', [text('wrong')]))]),
      'eis-anthropic-claude-4-6-opus'
    );
    expect(summary?.answer).toBeUndefined();
    expect(summary?.subjectChatSpans).toBe(0);
  });
});

describe('summarizeTraceSpans reasoning steps', () => {
  const toolSpan = (id: string, offset: number, tool: string) =>
    span(`execute_tool ${tool}`, id, offset, { 'gen_ai.tool.name': tool });

  it('orders subject narration before its tool step by start time', () => {
    const summary = summarizeTraceSpans(
      trace([
        toolSpan('t1', 20, 'platform.core.search'),
        span(`chat ${SUBJECT}`, 'a', 10, output('tool_calls', [text('Let me search.'), toolCall])),
        span(`chat ${SUBJECT}`, 'b', 30, output('stop', [text('done')])),
      ]),
      SUBJECT
    );
    expect(summary?.steps).toEqual([
      { type: 'reasoning', text: 'Let me search.' },
      { type: 'tool', toolId: 'platform.core.search' },
    ]);
    expect(summary?.toolIds).toEqual(['platform.core.search']);
  });

  it('concatenates text parts around tool_call parts', () => {
    const summary = summarizeTraceSpans(
      trace([
        span(
          `chat ${SUBJECT}`,
          'a',
          10,
          output('tool_calls', [text('first '), toolCall, text('second')])
        ),
      ]),
      SUBJECT
    );
    expect(summary?.steps).toEqual([{ type: 'reasoning', text: 'first second' }]);
  });

  it('ignores helper-model tool_calls spans with text', () => {
    const summary = summarizeTraceSpans(
      trace([
        span(`chat ${HELPER}`, 'a', 10, output('tool_calls', [text('helper narration')])),
        toolSpan('t1', 20, 'platform.core.search'),
      ]),
      SUBJECT
    );
    expect(summary?.steps).toEqual([{ type: 'tool', toolId: 'platform.core.search' }]);
  });

  it('emits no step for a tool_calls span with only tool_call parts or blank text', () => {
    const summary = summarizeTraceSpans(
      trace([
        span(`chat ${SUBJECT}`, 'a', 10, output('tool_calls', [toolCall])),
        span(`chat ${SUBJECT}`, 'b', 20, output('tool_calls', [text('  \n '), toolCall])),
      ]),
      SUBJECT
    );
    expect(summary?.steps).toEqual([]);
  });

  it('does not duplicate the final stop span text as a reasoning step', () => {
    const summary = summarizeTraceSpans(
      trace([span(`chat ${SUBJECT}`, 'a', 10, output('stop', [text('the answer')]))]),
      SUBJECT
    );
    expect(summary?.answer).toBe('the answer');
    expect(summary?.steps).toEqual([]);
  });

  it('emits no step for malformed output JSON and does not throw', () => {
    const summary = summarizeTraceSpans(
      trace([
        span(`chat ${SUBJECT}`, 'a', 10, { 'gen_ai.output.messages': '[{"finish_reason":"tool_' }),
        span(`chat ${SUBJECT}`, 'b', 20, { 'gen_ai.output.messages': '{"not":"an array"}' }),
        span(`chat ${SUBJECT}`, 'c', 30, { 'gen_ai.output.messages': 42 }),
      ]),
      SUBJECT
    );
    expect(summary?.steps).toEqual([]);
  });

  it('emits no reasoning steps without a subject model id', () => {
    const summary = summarizeTraceSpans(
      trace([span(`chat ${SUBJECT}`, 'a', 10, output('tool_calls', [text('narration')]))])
    );
    expect(summary?.steps).toEqual([]);
  });

  it('drops non-text, empty and non-string parts while keeping whitespace-only text', () => {
    const summary = summarizeTraceSpans(
      trace([
        span(`chat ${SUBJECT}`, 'a', 10, {
          'gen_ai.output.messages': JSON.stringify([
            {
              finish_reason: 'tool_calls',
              parts: [
                toolCall,
                null,
                { type: 'image', content: 'x.png' },
                { type: 'text', content: '' },
                { type: 'text', content: 7 },
                { type: 'text', content: '   ' },
                { type: 'text', content: 'kept' },
              ],
            },
          ]),
        }),
      ]),
      SUBJECT
    );

    // Whitespace-only parts are kept by design (so joined words stay apart); the rest are dropped.
    expect(summary?.steps).toEqual([{ type: 'reasoning', text: '   kept' }]);
  });

  it('skips a message whose parts are not an array without throwing', () => {
    const summary = summarizeTraceSpans(
      trace([
        span(`chat ${SUBJECT}`, 'a', 10, {
          'gen_ai.output.messages': JSON.stringify([
            { finish_reason: 'tool_calls', parts: 'not-an-array' },
            { finish_reason: 'tool_calls', parts: [text('still read')] },
          ]),
        }),
      ]),
      SUBJECT
    );

    expect(summary?.steps).toEqual([{ type: 'reasoning', text: 'still read' }]);
  });
});

describe('summarizeTraceSpans tool trail', () => {
  it('falls back to the span name when the tool name attribute is not a non-empty string', () => {
    const summary = summarizeTraceSpans(
      trace([
        span('execute_tool platform.core.search', 'a', 10, { 'gen_ai.tool.name': 'search' }),
        span('execute_tool platform.core.alerts', 'b', 20, { 'gen_ai.tool.name': '' }),
        span('execute_tool platform.core.findings', 'c', 30, { 'gen_ai.tool.name': 42 }),
        span('execute_tool platform.core.cases', 'd', 40),
      ]),
      SUBJECT
    );

    expect(summary?.toolIds).toEqual([
      'search',
      'platform.core.alerts',
      'platform.core.findings',
      'platform.core.cases',
    ]);
    expect(summary?.steps.map((step) => step.type)).toEqual(['tool', 'tool', 'tool', 'tool']);
  });
});

describe('summarizeTraceSpans tokens and latency', () => {
  const usage = (input: unknown, outputTokens: unknown) => ({
    'gen_ai.usage.input_tokens': input,
    'gen_ai.usage.output_tokens': outputTokens,
  });

  it('sums token usage over subject and helper chat spans, parsing numeric strings', () => {
    const summary = summarizeTraceSpans(
      trace([
        span(`chat ${SUBJECT}`, 'a', 10, usage('100', '20')),
        span(`chat ${HELPER}`, 'b', 20, usage(50, 5)),
        span(`chat ${SUBJECT}`, 'c', 30, usage(1, 2)),
      ]),
      SUBJECT
    );

    expect(summary?.inputTokens).toBe(151);
    expect(summary?.outputTokens).toBe(27);
  });

  it('ignores usage values that are not finite numbers, including NaN, Infinity and junk', () => {
    const summary = summarizeTraceSpans(
      trace([
        span(`chat ${SUBJECT}`, 'a', 10, usage('not a number', Number.NaN)),
        span(
          `chat ${SUBJECT}`,
          'b',
          20,
          usage(Number.POSITIVE_INFINITY, -Number.POSITIVE_INFINITY)
        ),
        span(`chat ${SUBJECT}`, 'c', 30, usage({ tokens: 5 }, ['6'])),
      ]),
      SUBJECT
    );

    expect(summary?.inputTokens).toBeUndefined();
    expect(summary?.outputTokens).toBeUndefined();
  });

  it('adds to a running total once an earlier span reported usage', () => {
    const summary = summarizeTraceSpans(
      trace([
        span(`chat ${SUBJECT}`, 'a', 10, usage('junk', 'junk')),
        span(`chat ${SUBJECT}`, 'b', 20, usage(10, 1)),
        span(`chat ${SUBJECT}`, 'c', 30, usage(2, undefined)),
      ]),
      SUBJECT
    );

    expect(summary?.inputTokens).toBe(12);
    expect(summary?.outputTokens).toBe(1);
  });

  it('treats a blank usage string as unreported rather than as zero', () => {
    const summary = summarizeTraceSpans(
      trace([span(`chat ${SUBJECT}`, 'a', 10, usage('', '  '))]),
      SUBJECT
    );

    expect(summary?.inputTokens).toBeUndefined();
    expect(summary?.outputTokens).toBeUndefined();
  });

  it('ignores a blank usage string next to a reported one instead of adding zero', () => {
    const summary = summarizeTraceSpans(
      trace([
        span(`chat ${SUBJECT}`, 'a', 10, usage('12', '')),
        span(`chat ${SUBJECT}`, 'b', 20, usage('', '7')),
      ]),
      SUBJECT
    );

    expect(summary?.inputTokens).toBe(12);
    expect(summary?.outputTokens).toBe(7);
  });

  it('returns undefined for a trace without spans', () => {
    const summary = summarizeTraceSpans(
      { trace_id: 't', total_spans: 0, spans: [] } as unknown as GetTraceResponse,
      SUBJECT
    );

    expect(summary).toBeUndefined();
  });

  it('falls back to the trace duration when every span has a parent inside the trace', () => {
    // A cycle: each span's parent is also in the set, so no span is a root.
    const summary = summarizeTraceSpans(
      {
        trace_id: 't',
        total_spans: 2,
        duration_ms: 100,
        spans: [
          { ...span(`chat ${SUBJECT}`, 'a', 10), parent_span_id: 'b', duration_ms: 10 },
          { ...span(`chat ${SUBJECT}`, 'b', 20), parent_span_id: 'a', duration_ms: 20 },
        ],
      } as unknown as GetTraceResponse,
      SUBJECT
    );

    expect(summary?.latencyMs).toBe(100);
  });

  it('uses the longest root span duration when there is more than one root', () => {
    const summary = summarizeTraceSpans(
      {
        trace_id: 't',
        total_spans: 3,
        duration_ms: 100,
        spans: [
          { ...span('invoke_agent A', 'root-1', 0), parent_span_id: undefined, duration_ms: 30 },
          { ...span('invoke_agent B', 'root-2', 0), parent_span_id: undefined, duration_ms: 45 },
          { ...span(`chat ${SUBJECT}`, 'a', 10), parent_span_id: 'root-1', duration_ms: 900 },
        ],
      } as unknown as GetTraceResponse,
      SUBJECT
    );

    expect(summary?.latencyMs).toBe(45);
  });

  it('ties equal start times in array order instead of moving either span', () => {
    const summary = summarizeTraceSpans(
      trace([
        span(`chat ${SUBJECT}`, 'same-a', 10, output('stop', [text('first in array')])),
        span(`chat ${SUBJECT}`, 'same-b', 10, output('stop', [text('second in array')])),
      ]),
      SUBJECT
    );

    // The last subject stop span in start order wins; with equal starts the array order holds.
    expect(summary?.answer).toBe('second in array');
  });

  it('keeps the last stop answer when a later subject span only called tools', () => {
    const summary = summarizeTraceSpans(
      trace([
        span(`chat ${SUBJECT}`, 'a', 10, output('stop', [text('the answer')])),
        span(`chat ${SUBJECT}`, 'b', 20, output('tool_calls', [toolCall])),
      ]),
      SUBJECT
    );

    // A tool-call turn is not a stop span, so it does not replace the answer.
    expect(summary?.answer).toBe('the answer');
  });
});
