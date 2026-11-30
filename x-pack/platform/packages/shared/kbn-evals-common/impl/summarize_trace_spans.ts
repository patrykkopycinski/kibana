/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { GetTraceResponse } from './schemas';

/** One hydrated step, in span start order. */
export type TraceSummaryStep =
  | { type: 'tool'; toolId: string }
  | { type: 'reasoning'; text: string };

/** Tool trail, narration, token totals, latency and final answer of one OTel trace. */
export interface TraceSummary {
  /** Tool names in call order, from `execute_tool` spans. */
  toolIds: string[];
  /** Tool calls interleaved with the model's narration, in span start order. */
  steps: TraceSummaryStep[];
  /** Summed over `chat *` spans; undefined when no span reported usage. */
  inputTokens?: number;
  outputTokens?: number;
  /** Root span duration in ms. */
  latencyMs?: number;
  /** Text of the last subject-model `chat` span that ended with `finish_reason: stop`; never from helper models. */
  answer?: string;
  /** Number of `chat` spans whose model matches the subject model id (0 = id mismatch). */
  subjectChatSpans?: number;
}

const EXECUTE_TOOL_PREFIX = 'execute_tool ';
const CHAT_PREFIX = 'chat ';

/** A finite number; undefined for anything else, including a blank string, which reports no usage rather than zero. */
const toNumber = (value: unknown): number | undefined => {
  const parsed =
    typeof value === 'string' ? (value.trim() === '' ? undefined : Number(value)) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : undefined;
};

/** EIS score docs say `eis-<model>-<major>-<minor>`, span names `chat <model>-<major>.<minor>`. */
const canonicalModelId = (id: string): string => id.replace(/^eis-/, '').replace(/\./g, '-');

interface OutputMessage {
  finish_reason?: unknown;
  parts?: unknown;
}

/**
 * Concatenated text parts (whitespace-only parts kept so words stay apart) of the messages that
 * ended with `finishReason`; `text` is undefined for none or bad JSON. `matched` says whether any
 * message ended that way at all, so a stop message without text is told apart from no stop message.
 * `unreadable` says the output could not be read at all: it is not a string, not JSON or not an
 * array, so it cannot say whether it was such a message.
 */
const textOfMessages = (
  raw: unknown,
  finishReason: string
): { matched: boolean; unreadable?: boolean; text?: string } => {
  if (typeof raw !== 'string') return { matched: false, unreadable: true };
  let messages: unknown;
  try {
    messages = JSON.parse(raw);
  } catch {
    return { matched: false, unreadable: true };
  }
  if (!Array.isArray(messages)) return { matched: false, unreadable: true };
  const matched = (messages as OutputMessage[]).filter(
    (message) => message && typeof message === 'object' && message.finish_reason === finishReason
  );
  const text = matched
    .flatMap((message) => (Array.isArray(message.parts) ? message.parts : []))
    .filter(
      (part): part is { type: 'text'; content: string } =>
        Boolean(part) &&
        part.type === 'text' &&
        typeof part.content === 'string' &&
        part.content.length > 0
    )
    .map((part) => part.content)
    .join('');
  return matched.length > 0
    ? { matched: true, ...(text.trim().length > 0 ? { text } : {}) }
    : { matched: false };
};

/** Text of a message that finished with `stop`, and whether the output was such a message. */
const finalTextOf = (raw: unknown) => textOfMessages(raw, 'stop');

/** Narration text of a message that finished with `tool_calls`; undefined if blank or bad JSON. */
const narrationOf = (raw: unknown): string | undefined => textOfMessages(raw, 'tool_calls').text;

/** `undefined` for a trace with no spans, so an empty trail never reads as "no tools called". */
export const summarizeTraceSpans = (
  { spans, duration_ms: durationMs }: GetTraceResponse,
  subjectModelId?: string
): TraceSummary | undefined => {
  if (spans.length === 0) {
    return undefined;
  }
  // Spans with an unparseable start time sort first, so they never win "last stop span".
  const startOf = (span: (typeof spans)[number]): number => {
    const time = Date.parse(span.start_time);
    return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
  };
  const ordered = [...spans].sort((a, b) => {
    const [startA, startB] = [startOf(a), startOf(b)];
    return startA === startB ? 0 : startA - startB;
  });

  const toolIds: string[] = [];
  const steps: TraceSummaryStep[] = [];
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let answer: string | undefined;
  let subjectChatSpans = 0;
  const subjectCanonical = subjectModelId ? canonicalModelId(subjectModelId) : undefined;
  const isSubjectSpan = (name: string): boolean =>
    subjectCanonical !== undefined &&
    name.startsWith(CHAT_PREFIX) &&
    canonicalModelId(name.slice(CHAT_PREFIX.length)) === subjectCanonical;

  for (const span of ordered) {
    if (span.name.startsWith(EXECUTE_TOOL_PREFIX)) {
      const named = span.attributes?.['gen_ai.tool.name'];
      const toolId =
        typeof named === 'string' && named.length > 0
          ? named
          : span.name.slice(EXECUTE_TOOL_PREFIX.length);
      toolIds.push(toolId);
      steps.push({ type: 'tool', toolId });
    } else if (span.name.startsWith(CHAT_PREFIX)) {
      const input = toNumber(span.attributes?.['gen_ai.usage.input_tokens']);
      const output = toNumber(span.attributes?.['gen_ai.usage.output_tokens']);
      if (input !== undefined) inputTokens = (inputTokens ?? 0) + input;
      if (output !== undefined) outputTokens = (outputTokens ?? 0) + output;
      if (isSubjectSpan(span.name)) {
        subjectChatSpans++;
        // Spans are start-ordered, so the last subject `stop` span wins. A stop span without
        // text still is that last one: the earlier stop text was not the final answer. A span
        // whose output cannot be read cannot say whether it was that last one either, so it ends
        // the earlier text the same way: that text was a draft, not an answer the trace shows.
        const final = finalTextOf(span.attributes?.['gen_ai.output.messages']);
        if (final.matched || final.unreadable) answer = final.text;
        const narration = narrationOf(span.attributes?.['gen_ai.output.messages']);
        if (narration !== undefined) steps.push({ type: 'reasoning', text: narration });
      }
    }
  }

  // The root is the span whose parent is outside the fetched set.
  const spanIds = new Set(spans.map((span) => span.span_id));
  const roots = spans.filter((span) => !span.parent_span_id || !spanIds.has(span.parent_span_id));
  const rootDuration =
    roots.length > 0 ? Math.max(...roots.map((root) => root.duration_ms)) : undefined;

  return {
    toolIds,
    steps,
    inputTokens,
    outputTokens,
    latencyMs: rootDuration ?? durationMs,
    ...(answer !== undefined ? { answer } : {}),
    ...(subjectModelId ? { subjectChatSpans } : {}),
  };
};
