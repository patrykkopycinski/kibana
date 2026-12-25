/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  buildRunRecord,
  usageCost,
  type ChainNode,
  type ChainTrace,
} from '@kbn/alertzero-journey-harness';
import type { EsClient } from '@kbn/scout';
import { resolvePricing } from './pricing';
import { withSummarizeStep, type SummaryRun } from './summary_runs';
import { addSummaryUsage, addTokenUsage, GENERATION_USAGE, HUNT_USAGE } from './token_usage';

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

/** As `mapTokenCountToDocument` writes it: reasoning is apart from the completion tokens. */
const row = (connectorId = '.openai-gpt-6-sol-chat_completion', cacheWrite?: number) => ({
  _source: {
    token_usage: {
      prompt_tokens: 100,
      completion_tokens: 6,
      thinking_tokens: 4,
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

describe('reasoning tokens', () => {
  it('prices the generation of the first live J2a run with its reasoning as output', async () => {
    // The run had two rows: 5787 input tokens, 5781 of them cache writes. The split between
    // the rows is assumed; the record holds their sum.
    const usageRow = (prompt: number, completion: number, thinking: number, written: number) => ({
      _source: {
        token_usage: {
          prompt_tokens: prompt,
          completion_tokens: completion,
          thinking_tokens: thinking,
          total_tokens: prompt + completion + thinking,
          cache_write_tokens: written,
        },
        inference: { connector_id: args.model },
      },
    });
    const { client } = esWith([usageRow(3000, 700, 200, 2997), usageRow(2787, 556, 197, 2784)]);
    const { trace: priced } = await addTokenUsage({
      ...args,
      esClient: client,
      trace: trace(node('gen', 'system-security-attack-discovery-batched-generation')),
      source: GENERATION_USAGE,
    });
    const [{ usage }] = priced.nodes;
    expect(usage).toMatchObject({ inputTokens: 5787, outputTokens: 1653 });
    expect(usageCost(usage!, resolvePricing(args.model).pricePerMTokens)).toBeCloseTo(0.04484, 5);
  });
});

describe('addSummaryUsage', () => {
  const run = (
    executionId: string,
    status: string,
    summarizeStarted?: boolean,
    extra: Partial<SummaryRun> = {}
  ): SummaryRun => ({
    executionId,
    workflowId: 'system-alertzero-investigation-summary',
    status: status as ChainNode['status'],
    summarizeStarted,
    ...(summarizeStarted === false ? { noModelCall: 'its summarize step never started' } : {}),
    ...extra,
  });
  const price = { input: 1_000_000, output: 2_000_000, cached: 0 };
  const summarize = async (runs: SummaryRun[] | undefined, client: EsClient) => {
    const summary = await addSummaryUsage({ ...args, esClient: client, runs, price });
    const record = buildRunRecord(
      trace(...summary.nodes),
      { workflows: {}, problems: [], passed: true },
      {
        journey: 'j',
        scenarioId: 's',
        incidentId: 'i',
        gitSha: 'g',
        modelPins: {},
        milestones: {},
        pricePerMTokens: price,
        sharedUsage: summary.sharedUsage,
        partialTrace: summary.partialTrace,
      }
    );
    return { summary, record };
  };

  it('prices two completed runs together once and a run cancelled in settle at 0', async () => {
    const { client, search } = esWith([row(), row()]);
    const { summary, record } = await summarize(
      [run('a', 'completed', true), run('b', 'completed', true), run('c', 'cancelled', false)],
      client
    );
    // Two rows of 80 input at 1, and 10 output (6 + 4 reasoning) at 2.
    expect(summary.record).toMatchObject({
      rows: 2,
      model_runs: 2,
      attributed: true,
      cost_usd: 200,
    });
    expect(summary.record.caveat).toBeUndefined();
    expect(record.segments.map((segment) => segment.shared_usage)).toStrictEqual([
      true,
      true,
      undefined,
    ]);
    expect(record.segments[2]).toMatchObject({
      cost_usd: 0,
      no_model_call: 'its summarize step never started',
    });
    expect(record.totals).toMatchObject({
      tokens: 220,
      cost_usd: 200,
      unattributed_segments: 0,
      shared_usage: { segments: 2, tokens: 220, cost_usd: 200 },
    });
    expect(search.mock.calls[0][0].query.bool.filter[0]).toStrictEqual({
      term: { 'inference.feature_id': 'agentic_investigations_summary' },
    });
  });

  it('says that a cancelled run which started the model step may have spent more', async () => {
    const { client } = esWith([row()]);
    const { summary } = await summarize(
      [run('a', 'completed', true), run('b', 'cancelled', true)],
      client
    );
    expect(summary.record).toMatchObject({ attributed: true, model_runs: 2 });
    expect(summary.record.caveat).toMatch('1 run(s) that did not complete had started summarize');
  });

  it.each<[string, SummaryRun[] | undefined, unknown[]]>([
    [
      'fewer rows than completed runs',
      [run('a', 'completed', true), run('b', 'completed', true)],
      [row()],
    ],
    ['no rows for a run that started the model step', [run('a', 'cancelled', true)], []],
    ['rows that no run accounts for', [run('a', 'cancelled', false)], [row()]],
    [
      'a row of another model',
      [run('a', 'completed', true)],
      [row('.anthropic-claude-5.5-sonnet-chat_completion')],
    ],
    ['unreadable steps', [run('a', 'cancelled', undefined, { stepsError: 'no steps' })], []],
    ['unreadable runs', undefined, []],
  ])('keeps the total unattributed with %s', async (_, runs, hits) => {
    const { client } = esWith(hits);
    const { summary, record } = await summarize(runs, client);
    expect(summary.record.attributed).toBe(false);
    expect(summary.sharedUsage).toBeUndefined();
    expect(record.totals.cost_usd).toBe('unattributed');
    expect(
      record.segments.every((segment) => segment.cost_usd !== 0 || segment.no_model_call)
    ).toBe(true);
  });

  it('records a failed rows read and keeps the total unattributed', async () => {
    const { client, search } = esWith([]);
    search.mockRejectedValue(new Error('boom'));
    const { summary, record } = await summarize([run('a', 'cancelled', false)], client);
    expect(summary.record).toMatchObject({ attributed: false, read_error: 'boom' });
    expect(record.totals.cost_usd).toBe('unattributed');
  });
});

describe('withSummarizeStep', () => {
  const space = (stepIds: string[] | number) =>
    ({
      spaceId: 'sp',
      headers: {},
      apiClient: {
        get: jest.fn().mockResolvedValue(
          typeof stepIds === 'number'
            ? { statusCode: stepIds, body: {} }
            : {
                statusCode: 200,
                body: { total: stepIds.length, results: stepIds.map((stepId) => ({ stepId })) },
              }
        ),
      },
    }) as unknown as Parameters<typeof withSummarizeStep>[0];
  const run = (status: string) => ({
    ...node('a', 'system-alertzero-investigation-summary'),
    status: status as ChainNode['status'],
  });

  it('marks a run cancelled in settle as having called no model', async () => {
    const result = await withSummarizeStep(space(['settle']), run('cancelled'));
    expect(result).toMatchObject({
      summarizeStarted: false,
      noModelCall: 'its summarize step never started',
    });
  });

  it('does not mark a cancelled run that started the model step', async () => {
    const result = await withSummarizeStep(space(['settle', 'summarize']), run('cancelled'));
    expect(result.summarizeStarted).toBe(true);
    expect(result.noModelCall).toBeUndefined();
  });

  it.each([
    ['cannot be read', space(403), 'cancelled'],
    ['of a completed run lack the model step', space(['settle']), 'completed'],
  ])('reports steps that %s instead of pricing the run at 0', async (_, api, status) => {
    const result = await withSummarizeStep(api, run(status));
    expect(result.stepsError).toBeDefined();
    expect(result.noModelCall).toBeUndefined();
  });
});
