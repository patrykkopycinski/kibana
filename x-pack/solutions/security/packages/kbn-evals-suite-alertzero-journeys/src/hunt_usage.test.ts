/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ChainNode, ChainTrace } from '@kbn/alertzero-journey-harness';
import type { EsClient } from '@kbn/scout';
import { addHuntUsage } from './hunt_usage';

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

describe('addHuntUsage', () => {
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
