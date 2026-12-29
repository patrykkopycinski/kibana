/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import http from 'http';

export interface HttpSinkServer {
  readonly port: number;
  readonly baseUrl: string;
  readonly alertFetchUrl: string;
  reset: () => void;
  getRequestCount: () => number;
  close: () => Promise<void>;
}

export const createHttpSinkServer = async (): Promise<HttpSinkServer> => {
  const requests: Array<{ method: string; url: string }> = [];

  const server = http.createServer((req, res) => {
    requests.push({ method: req.method ?? 'GET', url: req.url ?? '/' });
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, alerts: [] }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('HTTP sink failed to bind');
  }

  const port = address.port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const alertFetchUrl = `${baseUrl}/alerts`;

  return {
    port,
    baseUrl,
    alertFetchUrl,
    reset: () => {
      requests.length = 0;
    },
    getRequestCount: () => requests.length,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
};