/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { HttpHandler } from '@kbn/core/public';
import type { BulkInstallPackagesResponse } from '@kbn/fleet-plugin/common';
import type { ToolingLog } from '@kbn/tooling-log';

/** Fleet package that carries the Elastic prebuilt detection rules catalog. */
export const PREBUILT_RULES_PACKAGE = 'security_detection_engine';
export const FLEET_BULK_INSTALL_PATH = '/api/fleet/epm/packages/_bulk';
export const FLEET_API_VERSION = '2023-10-31';
/**
 * Lists the prebuilt rules that are not installed. Internal security_solution route, not
 * exported from a package.
 */
export const PREBUILT_RULES_INSTALLATION_REVIEW_PATH =
  '/internal/detection_engine/prebuilt_rules/installation/_review';
export const PREBUILT_RULES_INTERNAL_API_VERSION = '1';

export interface PrebuiltCatalogue {
  packageVersion: string;
  /** Prebuilt rules that can be installed in the space and are not. */
  installableRules: number;
}

/** Installs the latest prebuilt rules package and returns its version; no rule is installed. */
export const installPrebuiltRulesPackage = async ({
  fetch,
  log,
}: {
  fetch: HttpHandler;
  log: ToolingLog;
}): Promise<string> => {
  const name = PREBUILT_RULES_PACKAGE;
  log.info(`Installing the latest ${name} (prebuilt rules catalog)`);
  const { items } = await fetch<BulkInstallPackagesResponse>(FLEET_BULK_INSTALL_PATH, {
    method: 'POST',
    headers: { 'elastic-api-version': FLEET_API_VERSION },
    body: JSON.stringify({ packages: [name], force: false }),
  });
  const item = items?.find((candidate) => candidate.name === name);
  if (!item) {
    throw new Error(`Fleet returned no install result for ${name}`);
  }
  if ('error' in item) {
    throw new Error(`Fleet could not install ${name} (${item.statusCode}): ${item.error}`);
  }
  log.info(`Prebuilt rules catalog: ${name} ${item.version}`);
  return item.version;
};

/** Installs the package and fails when the space then has no prebuilt rule to install. */
export const preparePrebuiltCatalogue = async ({
  fetch,
  log,
  spaceId,
}: {
  fetch: HttpHandler;
  log: ToolingLog;
  spaceId: string;
}): Promise<PrebuiltCatalogue> => {
  const packageVersion = await installPrebuiltRulesPackage({ fetch, log });
  const { stats } = await fetch<{ stats?: { num_rules_to_install?: number } }>(
    `/s/${spaceId}${PREBUILT_RULES_INSTALLATION_REVIEW_PATH}`,
    {
      method: 'POST',
      headers: { 'elastic-api-version': PREBUILT_RULES_INTERNAL_API_VERSION },
      body: JSON.stringify({ per_page: 1 }),
    }
  );
  const installableRules = stats?.num_rules_to_install ?? 0;
  if (installableRules === 0) {
    throw new Error(
      `Setup failed: the prebuilt rule catalogue of space ${spaceId} is empty after installing ` +
        `${PREBUILT_RULES_PACKAGE} ${packageVersion}, so "no coverage" would be the only possible answer`
    );
  }
  log.info(`Prebuilt rules available to install: ${installableRules}`);
  return { packageVersion, installableRules };
};
