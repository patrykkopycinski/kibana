/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { ToolingLog } from '@kbn/tooling-log';
import { preparePrebuiltCatalogue, PREBUILT_RULES_PACKAGE } from './prebuilt_rules';

const installed = {
  items: [{ name: PREBUILT_RULES_PACKAGE, version: '9.9.9', result: { status: 'installed' } }],
};
const run = (fetch: jest.Mock) =>
  preparePrebuiltCatalogue({ fetch, log: new ToolingLog(), spaceId: 'eval-j5-1' });

describe('preparePrebuiltCatalogue', () => {
  it('fails the setup when the catalogue is empty after the install', async () => {
    const fetch = jest
      .fn()
      .mockResolvedValueOnce(installed)
      .mockResolvedValueOnce({ stats: { num_rules_to_install: 0 } });

    await expect(run(fetch)).rejects.toThrow(
      'the prebuilt rule catalogue of space eval-j5-1 is empty'
    );
  });

  it('returns the package version and the installable rules of the space, installing no rule', async () => {
    const fetch = jest
      .fn()
      .mockResolvedValueOnce(installed)
      .mockResolvedValueOnce({ stats: { num_rules_to_install: 1500 } });

    await expect(run(fetch)).resolves.toStrictEqual({
      packageVersion: '9.9.9',
      installableRules: 1500,
    });
    expect(fetch.mock.calls.map(([path]) => path)).toStrictEqual([
      '/api/fleet/epm/packages/_bulk',
      '/s/eval-j5-1/internal/detection_engine/prebuilt_rules/installation/_review',
    ]);
  });

  it('fails when Fleet reports an error for the package', async () => {
    const fetch = jest.fn().mockResolvedValueOnce({
      items: [{ name: PREBUILT_RULES_PACKAGE, statusCode: 502, error: 'registry unavailable' }],
    });

    await expect(run(fetch)).rejects.toThrow('registry unavailable');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
