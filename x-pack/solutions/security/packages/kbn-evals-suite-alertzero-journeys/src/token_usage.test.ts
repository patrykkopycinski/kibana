/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ChainNode, ChainTrace } from '@kbn/alertzero-journey-harness';
import type { EsClient } from '@kbn/scout';
import { addTokenUsage, GENERATION_USAGE, HUNT_USAGE } from './token_usage';

const addHuntUsage = (params: Omit<Parameters<typeof addTokenUsage>[0], 'source'>) =>
  addTokenUsage({ ...params, source: HUNT_USAGE });

const node = (executionId: string, workflowId: string, usage?: ChainNode['usage']): ChainNode => ({
  executionId,
  workflowId,
  status: 'completed' as ChainNode['status'],
  usage,
});
const hunt = (id = 'hunt') => node(id, 'system-security-hunt-execute');
const other = node('other', 'system-security-floor-alert-analysis', {
  inputTokens: 1,
  outputTokens: 1,
  totalTokens: 2,
});
const trace = (...nodes: ChainNode[]): ChainTrace => ({ rootExecutionId: 'other', nodes });

const row = (connectorId = '.openai-gpt-6-sol-chat_completion', cacheWrite?: number) => ({
  _source: {
    token_usage: {
      prompt_tokens: 100,
      completion_tokens: 10,
      total_tokens: 110,
      cached_tokens: 20,
      ...(cacheWrite === undefined ? {} : { cache_write_tokens: cacheWrite }),
    },
    inference: { connector_id: connectorId },
  },
});

const esWith = (hits: unknown[], total = hits.length) => {
  const search = jest.fn().mockResolvedValue({ hits: { hits, total: { value: total } } });
  const refresh = jest.fn().mockResolvedValue({});
  return { search, client: { search, indices: { refresh } } as unknown as EsClient };
};

const args = {
  spaceId: 'sp',
  since: '2026-12-25T00:00:00.000Z',
  model: '.openai-gpt-6-sol-chat_completion',
};

describe('addTokenUsage for Attack Discovery generation', () => {
  const generation = (id = 'gen', usage?: ChainNode['usage']) =>
    node(id, 'system-security-attack-discovery-batched-generation', usage);
  const readBatches = jest.fn<Promise<number>, [ChainNode]>();
  const add = (client: EsClient, ...nodes: ChainNode[]) =>
    addTokenUsage({
      ...args,
      esClient: client,
      trace: trace(...nodes),
      source: GENERATION_USAGE,
      readBatches,
    });

  beforeEach(() => {
    readBatches.mockReset().mockResolvedValue(2);
  });

  it('sums the generation rows onto the generation segment and records rows and batches', async () => {
    const { client, search } = esWith([row(), row()]);
    const run = generation();
    const result = await add(client, hunt(), run);

    expect(result.trace.nodes[0].usage).toBeUndefined();
    expect(result.trace.nodes[1].usage).toMatchObject({ inputTokens: 200, totalTokens: 220 });
    expect(result.record).toStrictEqual({
      rows: 2,
      batches: 2,
      attributed: true,
      connector_ids: ['.openai-gpt-6-sol-chat_completion'],
    });
    expect(readBatches).toHaveBeenCalledWith(run);
    expect(search.mock.calls[0][0].query.bool.filter[0]).toStrictEqual({
      term: { 'inference.feature_id': 'alertzero_ad_generation' },
    });
  });

  it.each([
    ['there are no rows', [], 0],
    ['a row is of another model', [row(), row('.anthropic-claude-5.5-sonnet-chat_completion')], 2],
    ['there are fewer rows than batches', [row()], 1],
  ])('leaves the generation segment without usage when %s', async (_, hits, total) => {
    const { client } = esWith(hits, total);
    const result = await add(client, generation());
    expect(result.trace.nodes[0].usage).toBeUndefined();
    expect(result.record).toMatchObject({ rows: total, batches: 2, attributed: false });
  });

  it('does not price no rows as zero when no batch ran', async () => {
    readBatches.mockResolvedValue(0);
    const { client } = esWith([]);
    const result = await add(client, generation());
    expect(result.trace.nodes[0].usage).toBeUndefined();
    expect(result.record.attributed).toBe(false);
  });

  it('does not attribute across two generation runs', async () => {
    const { client } = esWith([row(), row()]);
    const result = await add(client, generation('a'), generation('b'));
    expect(result.trace.nodes.map(({ usage }) => usage)).toStrictEqual([undefined, undefined]);
    expect(result.record).toMatchObject({ rows: 2, attributed: false });
  });

  it('does not count a generation run that reports its own usage twice', async () => {
    const { client, search } = esWith([row(), row()]);
    const reported = generation('gen', other.usage);
    const result = await add(client, reported);
    expect(result.trace.nodes[0]).toBe(reported);
    expect(search).not.toHaveBeenCalled();
  });

  it('records a failed rows read instead of throwing', async () => {
    const { client, search } = esWith([]);
    search.mockRejectedValue(new Error('boom'));
    const result = await add(client, generation());
    expect(result.record).toStrictEqual({ rows: 0, attributed: false, read_error: 'boom' });
  });

  it('keeps the row count and does not attribute when the batch count cannot be read', async () => {
    readBatches.mockRejectedValue(new Error('no batch total'));
    const { client } = esWith([row(), row()]);
    const result = await add(client, generation());
    expect(result.trace.nodes[0].usage).toBeUndefined();
    expect(result.record).toMatchObject({
      rows: 2,
      attributed: false,
      read_error: 'no batch total',
    });
  });
});

describe('addTokenUsage for the hunt', () => {
  it('sums the hunt rows of this space since the run started onto the hunt segment only', async () => {
    const { client, search } = esWith([row(undefined, 5), row()]);
    const result = await addHuntUsage({ ...args, esClient: client, trace: trace(other, hunt()) });

    expect(result.trace.nodes[0]).toBe(other);
    expect(result.trace.nodes[1].usage).toStrictEqual({
      inputTokens: 200,
      outputTokens: 20,
      cachedTokens: 40,
      cacheWriteTokens: 5,
      totalTokens: 220,
    });
    expect(result.record).toStrictEqual({
      rows: 2,
      attributed: true,
      connector_ids: ['.openai-gpt-6-sol-chat_completion'],
    });
    expect(search.mock.calls[0][0]).toMatchObject({
      index: '.kibana-inference-token-usage',
      query: {
        bool: {
          filter: [
            { term: { 'inference.feature_id': 'alertzero_hunt_sweep' } },
            { term: { 'inference.space_id': 'sp' } },
            { range: { '@timestamp': { gte: args.since } } },
          ],
        },
      },
    });
  });

  it.each([
    ['there are no rows', [], 0],
    ['a row is of another model', [row('.anthropic-claude-5.5-sonnet-chat_completion')], 1],
    ['not every row was returned', [row()], 2],
  ])('leaves the hunt segment without usage when %s', async (_, hits, total) => {
    const { client } = esWith(hits, total);
    const result = await addHuntUsage({ ...args, esClient: client, trace: trace(hunt()) });
    expect(result.trace.nodes[0].usage).toBeUndefined();
    expect(result.record.attributed).toBe(false);
  });

  it('still reads the rows when it is not allowed to refresh the log', async () => {
    const { client } = esWith([row()]);
    jest.mocked(client.indices.refresh).mockRejectedValue(new Error('security_exception'));
    const result = await addHuntUsage({ ...args, esClient: client, trace: trace(hunt()) });
    expect(result.record.attributed).toBe(true);
  });

  it('does not count the rows twice across two hunt runs', async () => {
    const { client } = esWith([row()]);
    const result = await addHuntUsage({
      ...args,
      esClient: client,
      trace: trace(hunt('a'), hunt('b')),
    });
    expect(result.trace.nodes.map(({ usage }) => usage)).toStrictEqual([undefined, undefined]);
  });

  it('does not overwrite a hunt run that reports its own usage', async () => {
    const { client, search } = esWith([row()]);
    const reported = node('hunt', 'system-security-hunt-execute', other.usage);
    const result = await addHuntUsage({ ...args, esClient: client, trace: trace(reported) });
    expect(result.trace.nodes[0]).toBe(reported);
    expect(search).not.toHaveBeenCalled();
  });

  it('records a failed read instead of throwing, so the run record is still written', async () => {
    const { client, search } = esWith([]);
    search.mockRejectedValue(new Error('boom'));
    const result = await addHuntUsage({ ...args, esClient: client, trace: trace(hunt()) });
    expect(result.record).toStrictEqual({ rows: 0, attributed: false, read_error: 'boom' });
  });
});
