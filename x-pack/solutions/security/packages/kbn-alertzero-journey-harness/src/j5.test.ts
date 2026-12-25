/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { EsClient } from '@kbn/scout-security';
import { writeCoverageGap } from './j5';

const gap = {
  spaceId: 's',
  indicatorId: 's-gap',
  title: 'title',
  description: 'description',
  content: 'content',
  technique: 'T1567',
  intervalMs: 1,
};

const clientOf = (index: jest.Mock) => ({ index }) as unknown as EsClient;

describe('writeCoverageGap', () => {
  it('writes a pending gap once ELSER can embed it', async () => {
    const index = jest
      .fn()
      .mockRejectedValueOnce(new Error('Model download task is currently running'))
      .mockResolvedValue({});
    await writeCoverageGap({ ...gap, esClient: clientOf(index) });
    expect(index).toHaveBeenCalledTimes(2);
    expect(index.mock.calls[1][0]).toMatchObject({
      id: 's-gap',
      document: { attributes: { status: 'pending', space_id: 's' } },
    });
  });

  it('throws an error ELSER does not explain', async () => {
    const index = jest.fn().mockRejectedValue(new Error('mapping conflict'));
    await expect(writeCoverageGap({ ...gap, esClient: clientOf(index) })).rejects.toThrow(
      'mapping conflict'
    );
    expect(index).toHaveBeenCalledTimes(1);
  });

  it('names the last retried error when the wait runs out', async () => {
    const index = jest.fn().mockRejectedValue(new Error('not allocated to any nodes'));
    await expect(
      writeCoverageGap({ ...gap, esClient: clientOf(index), timeoutMs: 5 })
    ).rejects.toThrow('Last retried error: Error: not allocated to any nodes');
  });
});
