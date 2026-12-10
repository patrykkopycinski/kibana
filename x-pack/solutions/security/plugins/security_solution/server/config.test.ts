/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { configSchema } from './config';

const TLS = { certificate: '/etc/kibana/detonate.crt', key: '/etc/kibana/detonate.key' };

describe('config', () => {
  describe('alertIgnoreFields', () => {
    test('should default to an empty array', () => {
      expect(configSchema.validate({}).alertIgnoreFields).toEqual([]);
    });

    test('should accept an array of strings', () => {
      expect(
        configSchema.validate({ alertIgnoreFields: ['foo.bar', 'mars.bar'] }).alertIgnoreFields
      ).toEqual(['foo.bar', 'mars.bar']);
    });

    test('should throw if a non string is being sent in', () => {
      expect(
        () =>
          configSchema.validate({
            alertIgnoreFields: 5,
          }).alertIgnoreFields
      ).toThrow('[alertIgnoreFields]: expected value of type [array] but got [number]');
    });

    test('should throw if we send in an invalid regular expression as a string', () => {
      expect(
        () =>
          configSchema.validate({
            alertIgnoreFields: ['/(/'],
          }).alertIgnoreFields
      ).toThrow(
        '[alertIgnoreFields]: "Invalid regular expression: /(/: Unterminated group" at array position 0'
      );
    });

    test('should throw with two errors if we send two invalid regular expressions', () => {
      expect(
        () =>
          configSchema.validate({
            alertIgnoreFields: ['/(/', '/(invalid/'],
          }).alertIgnoreFields
      ).toThrow(
        '[alertIgnoreFields]: "Invalid regular expression: /(/: Unterminated group" at array position 0. "Invalid regular expression: /(invalid/: Unterminated group" at array position 1'
      );
    });

    test('should throw with two errors with a valid string mixed in if we send two invalid regular expressions', () => {
      expect(
        () =>
          configSchema.validate({
            alertIgnoreFields: ['/(/', 'valid.string', '/(invalid/'],
          }).alertIgnoreFields
      ).toThrow(
        '[alertIgnoreFields]: "Invalid regular expression: /(/: Unterminated group" at array position 0. "Invalid regular expression: /(invalid/: Unterminated group" at array position 2'
      );
    });

    test('should accept a valid regular expression within the string', () => {
      expect(
        configSchema.validate({
          alertIgnoreFields: ['/(.*)/'],
        }).alertIgnoreFields
      ).toEqual(['/(.*)/']);
    });

    test('should accept two valid regular expressions', () => {
      expect(
        configSchema.validate({
          alertIgnoreFields: ['/(.*)/', '/(.valid*)/'],
        }).alertIgnoreFields
      ).toEqual(['/(.*)/', '/(.valid*)/']);
    });
  });

  describe('detonatePrototype', () => {
    test('leaves the block unset when it is not configured', () => {
      expect(configSchema.validate({}).detonatePrototype).toBeUndefined();
    });

    test('rejects the removed monthlyAllowance key', () => {
      expect(() =>
        configSchema.validate({ detonatePrototype: { monthlyAllowance: 100 } })
      ).toThrow(/monthlyAllowance/);
    });

    describe('api', () => {
      test('accepts an address with PEM paths for the client certificate', () => {
        expect(
          configSchema.validate({
            detonatePrototype: { api: { url: 'https://detonate.example', tls: TLS } },
          }).detonatePrototype
        ).toEqual({
          api: { url: 'https://detonate.example', tls: TLS },
        });
      });

      test('accepts an address without TLS material', () => {
        expect(
          configSchema.validate({ detonatePrototype: { api: { url: 'http://localhost:8787' } } })
            .detonatePrototype
        ).toEqual({ api: { url: 'http://localhost:8787' } });
      });

      test('rejects TLS material without an address', () => {
        expect(() => configSchema.validate({ detonatePrototype: { api: { tls: TLS } } })).toThrow(
          /api\.url/
        );
      });

      test('rejects TLS material next to a plain http address', () => {
        expect(() =>
          configSchema.validate({
            detonatePrototype: { api: { url: 'http://localhost:8787', tls: TLS } },
          })
        ).toThrow(/https:/);
      });

      test('rejects a certificate path without a key path', () => {
        expect(() =>
          configSchema.validate({
            detonatePrototype: {
              api: { url: 'https://detonate.example', tls: { certificate: TLS.certificate } },
            },
          })
        ).toThrow(/key/);
      });
    });
  });
});

describe('risk-score ES|QL profile sampling', () => {
  it('enables profiling every twenty pages by default', () => {
    expect(configSchema.validate({}).entityAnalytics.riskEngine).toMatchObject({
      esqlProfiling: true,
      esqlProfilingInterval: 20,
    });
  });
  it.each([1, 20, 100])('accepts a %i-page interval', (esqlProfilingInterval) => {
    expect(
      configSchema.validate({ entityAnalytics: { riskEngine: { esqlProfilingInterval } } })
        .entityAnalytics.riskEngine.esqlProfilingInterval
    ).toBe(esqlProfilingInterval);
  });

  it.each([0, -1, 1.5])('rejects interval %s', (esqlProfilingInterval) => {
    expect(() =>
      configSchema.validate({ entityAnalytics: { riskEngine: { esqlProfilingInterval } } })
    ).toThrow();
  });
});
