/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { request as httpRequest } from 'http';
import { createLlmProxy, type LlmProxy } from '@kbn/ftr-llm-proxy';
import { ToolingLog } from '@kbn/tooling-log';
import { startScriptedModel } from './scripted_model';

const log = new ToolingLog();
let proxy: LlmProxy;

/** POSTs one chat completion to the proxy and returns the assistant's content. */
const ask = (body: Record<string, unknown>): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    // node's http client, not the jsdom test environment's fetch
    const request = httpRequest(
      `http://127.0.0.1:${proxy.getPort()}/v1/chat/completions`,
      { method: 'POST', headers: { 'content-type': 'application/json' } },
      (response) => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => (data += chunk));
        response.on('end', () => {
          const json = JSON.parse(data) as {
            choices?: Array<{ message?: { content?: unknown; tool_calls?: unknown[] } }>;
          };
          const { content, tool_calls: toolCalls } = json.choices?.[0]?.message ?? {};
          resolve(toolCalls?.length ? toolCalls : content);
        });
      }
    );
    request.on('error', reject);
    request.end(payload);
  });

beforeEach(async () => {
  proxy = await createLlmProxy(log);
});

afterEach(() => {
  proxy.close();
});

describe('scripted model text replies', () => {
  const force = (name: string, parameters?: Record<string, unknown>): Record<string, unknown> => ({
    messages: [{ role: 'user', content: 'Classify.' }],
    tool_choice: { type: 'function', function: { name } },
    tools: [{ type: 'function', function: { name, parameters: parameters ?? {} } }],
  });

  it('answers a forced tool call with the arguments the test picked', async () => {
    const model = startScriptedModel({
      proxy,
      log,
      pickStructuredAnswer: () => undefined,
      pickForcedToolArgs: (toolName, body) =>
        toolName === 'extract_structured_response'
          ? { response: { requestTools: body.tools?.length } }
          : undefined,
    });
    const content = await ask(force('extract_structured_response'));
    expect(content).toMatchObject([
      {
        function: {
          name: 'extract_structured_response',
          arguments: '{"response":{"requestTools":1}}',
        },
      },
    ]);
    expect(model.answeredToolCalls).toStrictEqual(['extract_structured_response']);
    expect(model.unansweredToolCalls).toStrictEqual([]);
    model.stop();
  });

  it('sends a reply only once the test stops holding it', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const heldMessages: unknown[] = [];
    const model = startScriptedModel({
      proxy,
      log,
      pickStructuredAnswer: () => undefined,
      holdReply: (body) => {
        heldMessages.push(body.messages[0].content);
        return held;
      },
    });
    let answered = false;
    const content = ask(force('set_title')).then((value) => {
      answered = true;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(heldMessages).toStrictEqual(['Classify.']);
    expect(answered).toBe(false);
    release();
    expect(await content).toMatchObject([{ function: { name: 'set_title' } }]);
    model.stop();
  });

  it('keeps the default text for an unknown forced tool call when no picker is given', async () => {
    const model = startScriptedModel({
      proxy,
      log,
      pickStructuredAnswer: () => undefined,
    });
    expect(await ask(force('extract_structured_response'))).toBe('The investigation is complete.');
    expect(model.answeredToolCalls).toStrictEqual([]);
    expect(model.unansweredToolCalls).toStrictEqual(['extract_structured_response']);
    model.stop();
  });

  it('gives a picker without a reply the fixed arguments, or text', async () => {
    const model = startScriptedModel({
      proxy,
      log,
      pickStructuredAnswer: () => undefined,
      pickForcedToolArgs: () => undefined,
    });
    expect(await ask(force('set_title'))).toMatchObject([
      { function: { name: 'set_title', arguments: expect.stringContaining('Scripted review') } },
    ]);
    expect(await ask(force('extract_structured_response'))).toBe('The investigation is complete.');
    model.stop();
  });

  it('routes structured_answer through the structured answer picker', async () => {
    const model = startScriptedModel({
      proxy,
      log,
      pickStructuredAnswer: (properties) => ({ verdict: properties.join(',') }),
      pickForcedToolArgs: () => ({ response: 'must not be sent' }),
    });
    expect(
      await ask(
        force('structured_answer', {
          type: 'object',
          properties: { passed: { type: 'boolean' }, notes: { type: 'string' } },
        })
      )
    ).toMatchObject([
      { function: { name: 'structured_answer', arguments: '{"verdict":"passed,notes"}' } },
    ]);
    expect(model.unansweredToolCalls).toStrictEqual([]);
    model.stop();
  });
  it('answers a request that forces no tool call with the text the test picked', async () => {
    const model = startScriptedModel({
      proxy,
      log,
      pickStructuredAnswer: () => undefined,
      pickTextReply: ({ messages }) => `Picked: ${messages?.[0]?.content}`,
    });
    expect(await ask({ messages: [{ role: 'user', content: 'Classify these alerts.' }] })).toBe(
      'Picked: Classify these alerts.'
    );
    expect(model.unansweredToolCalls).toStrictEqual([]);
    model.stop();
  });

  it('falls back to the default text when the picker has no reply', async () => {
    const model = startScriptedModel({
      proxy,
      log,
      pickStructuredAnswer: () => undefined,
      pickTextReply: () => undefined,
    });
    expect(await ask({ messages: [{ role: 'user', content: 'Classify.' }] })).toBe(
      'The investigation is complete.'
    );
    model.stop();
  });

  it('keeps a forced tool call ahead of the text reply', async () => {
    const model = startScriptedModel({
      proxy,
      log,
      pickStructuredAnswer: () => undefined,
      pickTextReply: () => 'Text that must not be sent',
    });
    const content = await ask({
      messages: [{ role: 'user', content: 'Title?' }],
      tool_choice: { type: 'function', function: { name: 'set_title' } },
      tools: [{ type: 'function', function: { name: 'set_title', parameters: {} } }],
    });
    expect(content).toMatchObject([
      { function: { name: 'set_title', arguments: expect.stringContaining('Scripted review') } },
    ]);
    expect(model.answeredToolCalls).toStrictEqual(['set_title']);
    model.stop();
  });
});
