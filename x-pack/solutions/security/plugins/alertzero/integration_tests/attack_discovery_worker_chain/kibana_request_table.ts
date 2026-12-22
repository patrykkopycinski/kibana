/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { KibanaRequest } from '@kbn/core/server';
import type {
  HttpSelfFetchOptions,
  HttpSelfResponse,
  HttpSelfScopedClient,
} from '@kbn/core-http-server';

export interface RecordedKibanaCall {
  method: string;
  /** The path with its query string, exactly as the self client received it. */
  path: string;
  body: unknown;
  query: unknown;
}

/**
 * A canned response for one `method + path` pair. `body` is the JSON the route
 * answers with; `status` defaults to 200. A 4xx/5xx `status` produces the error
 * a `kibana.request` step sees, so a test can fail a route on purpose.
 */
export interface KibanaRouteResponse {
  status?: number;
  body: unknown;
}

/** A route key: `METHOD path`, the path including its query string. */
export type KibanaRouteKey = `${Uppercase<string>} ${string}`;

/**
 * Mocks `coreStart.http.selfClient.asScoped(request).fetch` with a table: one
 * canned body per `method + path`, every call recorded, and a THROW for any
 * pair the table does not list. There is no wildcard default: a step reaching
 * a route the test did not declare fails the test instead of passing on a
 * generic `200`. Tests assert the recorded call list, so an unexpected extra
 * call fails too.
 */
export const installKibanaRequestTable = ({
  coreStart,
  fakeRequest,
  routes,
}: {
  coreStart: ReturnType<typeof import('@kbn/core/server/mocks').coreMock.createStart>;
  fakeRequest: KibanaRequest;
  routes: Record<KibanaRouteKey, KibanaRouteResponse>;
}): {
  fetchMock: jest.Mock;
  calls: () => Array<RecordedKibanaCall>;
  /** Adds or replaces a route after installation. */
  setRoute: (key: KibanaRouteKey, response: KibanaRouteResponse) => void;
} => {
  jest.mocked(coreStart.http.basePath.prepend).mockImplementation((path: string) => path);
  const table = new Map<string, KibanaRouteResponse>(Object.entries(routes));
  const recorded: Array<RecordedKibanaCall> = [];

  const fetchMock = jest.fn(
    async (path: string, options: HttpSelfFetchOptions = {}): Promise<HttpSelfResponse> => {
      const method = (options.method ?? 'GET').toUpperCase();
      recorded.push({ method, path, body: options.body, query: options.query });
      const response = table.get(`${method} ${path}`);
      if (!response) {
        throw new Error(
          `installKibanaRequestTable: no canned response for ${method} ${path} (known: ${[
            ...table.keys(),
          ].join(' | ')})`
        );
      }
      return selfClientResponse(
        `http://localhost:5601${path}`,
        response.status ?? 200,
        response.body
      );
    }
  );

  const scopedClient: HttpSelfScopedClient = {
    fetch: ((_path: string, _options?: HttpSelfFetchOptions & { asResponse?: boolean }) =>
      fetchMock(_path, _options)) as HttpSelfScopedClient['fetch'],
  };
  jest.mocked(coreStart.http.selfClient.asScoped).mockImplementation((request: KibanaRequest) => {
    if (request !== fakeRequest) {
      throw new Error('installKibanaRequestTable: self client scoped to an unexpected request');
    }
    return scopedClient;
  });

  return {
    fetchMock,
    calls: () => recorded.map((call) => ({ ...call })),
    setRoute: (key, response) => {
      table.set(key, response);
    },
  };
};

/**
 * The `{ request, response }` pair `callKibanaApi` destructures off the self
 * client, shaped by hand (the Jest `Response` carries no body).
 */
const selfClientResponse = (url: string, status: number, body: unknown): HttpSelfResponse => {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  let read = false;
  const response = {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    body: {
      getReader: () => ({
        read: async () => {
          if (read) {
            return { done: true, value: undefined };
          }
          read = true;
          return { done: false, value: bytes };
        },
        releaseLock: () => {},
        cancel: async () => {},
      }),
    },
  };
  return {
    fetchOptions: { path: url },
    request: { url } as Request,
    response: response as unknown as Response,
  };
};
