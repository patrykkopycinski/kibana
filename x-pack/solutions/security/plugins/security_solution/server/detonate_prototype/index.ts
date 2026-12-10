/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/**
 * Detonate prototype — server entry point.
 *
 * The whole prototype attaches to Kibana through this one function, and
 * detaches by deleting the call. It is gated on an experimental feature flag
 * and on the service address being configured: a deployment that sets neither
 * is completely unaffected.
 */

import type { ElasticsearchClient, KibanaRequest, Logger } from '@kbn/core/server';
import type { SecurityPluginStart } from '@kbn/security-plugin/server';
import { SslConfig, sslSchema } from '@kbn/server-http-tools';
import { Agent } from 'undici';

import type { SecuritySolutionPluginRouter } from '../types';
import type { EndpointAppContextService } from '../endpoint/endpoint_app_context_services';
import type { DetonateClient } from './client';
import { createDetonateClient } from './client';
import { registerDetonatePrototypeRoutes } from './routes';
import { createRunRecorder } from './results_store';
import type { RecordRun } from './results_store';
import type { HasDetonatePrivilege } from './authz';
import { createDetonatePrivilegeChecker } from './authz';

export type { DetonateClient } from './client';
export type { DetonateAccess, HasDetonatePrivilege } from './authz';
export { DetonateServiceError, createDetonateClient } from './client';

/**
 * Default service address. A localhost port is useless to anyone but the
 * developer running the simulator, which is the point: no deployment address
 * appears in this repository.
 */
const DEFAULT_SERVICE_URL = 'http://127.0.0.1:8787';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** The `api.tls` block as the operator wrote it: paths to PEM files. */
export interface DetonateTlsConfig {
  certificate: string;
  key: string;
  ca?: string;
}

export interface DetonatePrototypeSetupDeps {
  router: SecuritySolutionPluginRouter;
  logger: Logger;
  /** `xpack.securitySolution.detonatePrototype.serviceUrl`, when set. */
  serviceUrl?: string;
  /** `xpack.securitySolution.detonatePrototype.api.url`, when set. Read ahead of `serviceUrl`. */
  apiUrl?: string;
  /** `xpack.securitySolution.detonatePrototype.api.tls`, when set. */
  tls?: DetonateTlsConfig;
  /** The experimental flag that gates the entire prototype. */
  enabled: boolean;
  /** Resolves the Security Solution privileges and the acting user. */
  endpointAppContextService: EndpointAppContextService;
  /** Resolves the Detonate sub-feature privilege. */
  getSecurityStart: () => Promise<SecurityPluginStart>;
  /** Kibana's internal user, which writes the hidden sandbox stream. */
  getInternalEsClient: () => Promise<ElasticsearchClient>;
  /** The caller's own ES client routed across the space's projects. */
  getScopedEsClient: (request: KibanaRequest) => Promise<ElasticsearchClient>;
}

/** Hands a surface the client for the request it is serving. */
export type GetDetonateClient = (request: KibanaRequest) => DetonateClient;

export interface DetonatePrototype {
  getClient: GetDetonateClient;
  /** Shared by the routes and the Agent Builder tools, so both gate identically. */
  hasDetonatePrivilege: HasDetonatePrivilege;
  /** Writes a run into the space's results index; never throws. */
  recordRun: RecordRun;
  /** Kibana's internal user, which reads the results index the lookups answer from. */
  getInternalEsClient: () => Promise<ElasticsearchClient>;
  /** Closes the outbound connection pool. Nothing to do when the service is plain `http`. */
  stop: () => Promise<void>;
}

/**
 * Builds the outbound dispatcher from the configured TLS material, the way the
 * serverless plugin's usage reporter does. Returns nothing without `api.tls`:
 * the config schema only accepts it next to an `https:` address.
 *
 * `SslConfig` reads the PEM files, so a missing file fails at startup rather
 * than at the first call. Its `rejectUnauthorized` describes how a Kibana
 * listener treats client certificates and is `false` here, so it is not used:
 * this is a client, and it always verifies the service's certificate.
 */
export const createDispatcher = (tls: DetonateTlsConfig | undefined): Agent | undefined => {
  if (!tls) {
    return undefined;
  }

  const tlsConfig = new SslConfig(
    sslSchema.validate({
      enabled: true,
      certificate: tls.certificate,
      key: tls.key,
      certificateAuthorities: tls.ca,
    })
  );

  return new Agent({
    connect: {
      rejectUnauthorized: true,
      cert: tlsConfig.certificate,
      key: tlsConfig.key,
      ca: tlsConfig.certificateAuthorities,
      allowPartialTrustChain: true,
    },
  });
};

/**
 * Wire the prototype's routes, if it is switched on. Returns the client and the
 * privilege check when registered so the Agent Builder skill shares them rather
 * than constructing its own.
 */
export const setupDetonatePrototype = ({
  router,
  logger,
  serviceUrl,
  apiUrl,
  tls,
  enabled,
  endpointAppContextService,
  getSecurityStart,
  getInternalEsClient,
  getScopedEsClient,
}: DetonatePrototypeSetupDeps): DetonatePrototype | undefined => {
  if (!enabled) {
    return undefined;
  }

  const scopedLogger = logger.get('detonatePrototype');
  const baseUrl = apiUrl ?? serviceUrl ?? DEFAULT_SERVICE_URL;
  const dispatcher = createDispatcher(tls);
  // Constructed once and shared. The client holds no connection, so building
  // it eagerly costs nothing and keeps the surfaces from disagreeing about
  // timeouts or the base URL.
  const client = createDetonateClient({
    baseUrl,
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    logger: scopedLogger,
    dispatcher,
  });
  const getClient: GetDetonateClient = () => client;
  scopedLogger.info(
    `Detonate prototype enabled; proxying to the detonation service configured at ${baseUrl}`
  );

  const hasDetonatePrivilege = createDetonatePrivilegeChecker({
    endpointAppContextService,
    getSecurityStart,
  });

  const recordRun = createRunRecorder({ getInternalEsClient, logger: scopedLogger });

  registerDetonatePrototypeRoutes({
    router,
    logger: scopedLogger,
    getClient,
    endpointAppContextService,
    recordRun,
    hasDetonatePrivilege,
    getInternalEsClient,
    getScopedEsClient,
  });

  return {
    getClient,
    hasDetonatePrivilege,
    recordRun,
    getInternalEsClient,
    stop: async () => {
      await dispatcher?.close();
    },
  };
};
