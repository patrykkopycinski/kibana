/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { readFileSync } from 'fs';
import type { Socket } from 'net';
import type { TLSSocket } from 'tls';
import { createServer } from 'https';
import type { Server } from 'https';

import {
  CA_CERT_PATH,
  ES_CERT_PATH,
  ES_KEY_PATH,
  KBN_CERT_PATH,
  KBN_KEY_PATH,
} from '@kbn/dev-utils';
import { loggerMock } from '@kbn/logging-mocks';

import type { DetonateTask } from '../../common/detonate_prototype';
import { createDetonateClient, DetonateServiceError } from './client';
import { createDispatcher } from '.';

const readPem = (path: string) => readFileSync(path, 'utf8');

/** `https.createServer` types its handler's socket as a plain one, though it is always TLS. */
const isTlsSocket = (socket: Socket): socket is TLSSocket =>
  typeof (socket as TLSSocket).getPeerCertificate === 'function';

const rawTask = (): DetonateTask => ({
  id: 'task-1',
  created_at: '2026-11-01T10:00:00.000Z',
  tags: [],
  sample_hash: 'a'.repeat(64),
  agent_version: '9.3.0',
  telemetry_cluster_version: '9.3.0',
  last_worker_name: 'detonate.workers.make_summary',
  last_worker_status: 'success',
  exec_wait_secs: 60,
  pre_exec_commands: [],
  exec_commands: [],
  vm_has_internet: false,
  agent_integrations_extra: [],
  agent_integration_policies_patches: {},
  agent_defend_integration_policy_artifacts_url: 'https://artifacts.security.elastic.co/',
  ancillary_files: [],
  files: [],
  vm_tags: [],
  vm_globs_to_collect: [],
  vm_provision_retries: 0,
  vm_infra_cleanup_attempted: false,
  production_endpoint_alert_groups: [],
  diagnostic_endpoint_alert_groups: [],
  production_detection_alert_groups: [],
});

/**
 * The real handshake, which a mocked `fetch` cannot show: the dispatcher built
 * from `api.tls` has to present the client certificate, and has to verify the
 * service's certificate. Kibana's dev certificates stand in, with the server
 * holding Elasticsearch's and the client Kibana's.
 */
describe('Detonate client TLS', () => {
  let server: Server;
  let baseUrl: string;
  let presentedSubject: string | undefined;

  beforeAll((done) => {
    server = createServer(
      {
        cert: readPem(ES_CERT_PATH),
        key: readPem(ES_KEY_PATH),
        ca: readPem(CA_CERT_PATH),
        requestCert: true,
      },
      (request, response) => {
        if (isTlsSocket(request.socket)) {
          presentedSubject = request.socket.getPeerCertificate(true)?.subject?.CN;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(rawTask()));
      }
    );
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address !== 'string') {
        baseUrl = `https://localhost:${address.port}`;
      }
      done();
    });
  });

  afterAll((done) => {
    server.close(done);
  });

  test('presents the configured client certificate and trusts the configured CA', async () => {
    const dispatcher = createDispatcher({
      certificate: KBN_CERT_PATH,
      key: KBN_KEY_PATH,
      ca: CA_CERT_PATH,
    });
    if (!dispatcher) {
      throw new Error('expected a dispatcher for a TLS config');
    }

    const task = await createDetonateClient({
      baseUrl,
      requestTimeoutMs: 5_000,
      logger: loggerMock.create(),
      dispatcher,
    }).submitHash({ sample_hash: 'a'.repeat(64) });

    expect(task.id).toBe('task-1');
    expect(presentedSubject).toBe('kibana');
    await dispatcher.close();
  });

  test('refuses a service certificate the configured CA did not sign', async () => {
    const dispatcher = createDispatcher({ certificate: KBN_CERT_PATH, key: KBN_KEY_PATH });
    if (!dispatcher) {
      throw new Error('expected a dispatcher for a TLS config');
    }

    const client = createDetonateClient({
      baseUrl,
      requestTimeoutMs: 5_000,
      logger: loggerMock.create(),
      dispatcher,
    });

    await expect(client.submitHash({ sample_hash: 'a'.repeat(64) })).rejects.toThrow(
      DetonateServiceError
    );
    await dispatcher.close();
  });
});
