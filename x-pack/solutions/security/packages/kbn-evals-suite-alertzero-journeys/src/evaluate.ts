/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { evaluate as base, getInferenceEndpointId } from '@kbn/evals';
import { apiClientFixture, mergeTests } from '@kbn/scout';
import type { JourneySpace, JourneySpaceOptions } from './journey_space';
import { createJourneySpace } from './journey_space';

export const evaluate = mergeTests(base, apiClientFixture).extend<{
  journeySpace: (options: JourneySpaceOptions) => Promise<JourneySpace>;
}>({
  journeySpace: async ({ apiClient, samlAuth, kbnClient, esClient, connector }, use) => {
    // Only an inference endpoint is visible from the journey's own space: a stack connector
    // belongs to the space it was created in.
    const inferenceId = getInferenceEndpointId(connector);
    if (!inferenceId) {
      throw new Error(
        `Connector "${connector.name}" (${connector.id}) is not an inference endpoint. The journeys run on inference endpoints only`
      );
    }
    const cleanups: Array<() => Promise<void>> = [];
    await use(async (options) => {
      const { space, cleanup } = await createJourneySpace({
        ...options,
        apiClient,
        samlAuth,
        kbnClient,
        esClient,
        connectorId: connector.id,
        inferenceId,
      });
      cleanups.push(cleanup);
      await space.setup();
      return space;
    });
    for (const cleanup of cleanups) {
      await cleanup();
    }
  },
});

export { tags } from '@kbn/evals';
