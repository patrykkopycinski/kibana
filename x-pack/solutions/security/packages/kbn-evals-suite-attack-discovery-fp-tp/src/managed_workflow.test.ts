/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { HttpHandler } from '@kbn/core/public';
import { readManagedWorkflow } from './managed_workflow';

const httpError = (status: number) => Object.assign(new Error(`${status} error`), { status });

describe('readManagedWorkflow', () => {
  const options = { maxAttempts: 3, retryDelayMs: 0 };
  let fetch: jest.Mock;

  beforeEach(() => {
    fetch = jest.fn();
  });

  it('returns the workflow once it is installed', async () => {
    fetch.mockRejectedValueOnce(httpError(404)).mockResolvedValue({ enabled: true });
    await expect(
      readManagedWorkflow(fetch as unknown as HttpHandler, 'wf', options)
    ).resolves.toEqual({ enabled: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][0]).toBe('/api/workflows/workflow/wf');
  });

  it('retries a 404 carried on the response, as core fetch reports it', async () => {
    fetch
      .mockRejectedValueOnce(Object.assign(new Error('Not Found'), { response: { status: 404 } }))
      .mockResolvedValue({ enabled: false });
    await expect(
      readManagedWorkflow(fetch as unknown as HttpHandler, 'wf', options)
    ).resolves.toEqual({ enabled: false });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('throws other errors without retrying', async () => {
    fetch.mockRejectedValue(httpError(403));
    await expect(
      readManagedWorkflow(fetch as unknown as HttpHandler, 'wf', options)
    ).rejects.toThrow('403 error');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('throws the 404 after the last attempt', async () => {
    fetch.mockRejectedValue(httpError(404));
    await expect(
      readManagedWorkflow(fetch as unknown as HttpHandler, 'wf', options)
    ).rejects.toThrow('404 error');
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
