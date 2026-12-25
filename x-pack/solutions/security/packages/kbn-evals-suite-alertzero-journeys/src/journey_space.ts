/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  expectStatus,
  INTERNAL_V1_HEADERS,
  pinModelToEndpoint,
  type SpaceArgs,
} from '@kbn/alertzero-journey-harness';
import { ALERTZERO_ENABLED_SETTING_ID } from '@kbn/alertzero-common';
import type { ApiClientFixture, EsClient, KbnClient, SamlAuth } from '@kbn/scout';

export interface JourneySpaceOptions {
  /** Start of the space id; a timestamp makes it unique per run. */
  prefix: string;
  /** The AlertZero inference features the journey's steps resolve their model through. */
  featureIds: readonly string[];
  /** The space's default data view patterns. */
  indexPatterns: string[];
}

/** A fresh space with AlertZero on and its model features pinned to the run's connector. */
export interface JourneySpace extends SpaceArgs {
  connectorId: string;
  inferenceId: string;
  setup: () => Promise<void>;
}

export const createJourneySpace = async ({
  prefix,
  featureIds,
  indexPatterns,
  apiClient,
  samlAuth,
  kbnClient,
  esClient,
  connectorId,
  inferenceId,
}: JourneySpaceOptions & {
  apiClient: ApiClientFixture;
  samlAuth: SamlAuth;
  kbnClient: KbnClient;
  esClient: EsClient;
  connectorId: string;
  inferenceId: string;
}): Promise<{ space: JourneySpace; cleanup: () => Promise<void> }> => {
  const spaceId = `${prefix}-${Date.now()}`;
  const { cookieHeader } = await samlAuth.asInteractiveUser('admin');
  const headers = { ...INTERNAL_V1_HEADERS, ...cookieHeader };

  const setup = async () => {
    await kbnClient.request({
      method: 'POST',
      path: '/api/spaces/space',
      body: { id: spaceId, name: spaceId, disabledFeatures: [] },
    });
    const settings = await apiClient.post(`s/${spaceId}/internal/kibana/settings`, {
      headers,
      responseType: 'json',
      body: {
        changes: {
          [ALERTZERO_ENABLED_SETTING_ID]: true,
          'securitySolution:defaultIndex': indexPatterns,
        },
      },
    });
    expectStatus(`Enable AlertZero in ${spaceId}`, settings);
    await pinModelToEndpoint({
      apiClient,
      headers,
      spaceId,
      endpointId: inferenceId,
      featureIds,
    });
  };

  // Deleting the space leaves its alerts index behind. Both steps run even if the first fails.
  const cleanup = async () => {
    try {
      const alias = `.alerts-security.alerts-${spaceId}`;
      // Resolved by name, because wildcard deletes are refused by default.
      const backing = Object.keys(
        await esClient.indices.get({ index: alias, ignore_unavailable: true })
      );
      if (backing.length > 0) {
        await esClient.indices.delete({ index: backing });
      }
    } finally {
      await kbnClient.request({ method: 'DELETE', path: `/api/spaces/space/${spaceId}` });
    }
  };

  return {
    space: { apiClient, headers, spaceId, connectorId, inferenceId, setup },
    cleanup,
  };
};
