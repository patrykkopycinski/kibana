/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { FpTpWorld } from '../../world';
import { buildFpTpExampleWorld } from '..';
import { BOTSV3_EXAMPLES } from './examples';

interface EventSource {
  readonly event?: { readonly category?: readonly string[] };
  readonly process?: {
    readonly pid?: number;
    readonly parent?: { readonly name?: string; readonly pid?: number };
  };
  readonly destination?: { readonly domain?: string };
}

const USER_PARENTS = new Set(['browser_broker.exe']);
const MANAGEMENT_PARENTS = new Set(['svchost.exe', 'ccmexec.exe', 'agentexecutor.exe']);

const eventSources = (world: FpTpWorld): EventSource[] =>
  world.events.map(({ source }) => source as EventSource);

/**
 * Reads each world check from the seeded evidence, independently of the declared labels.
 * A host with any role other than an employee workstation is neutral, as the workflow's
 * `entity_role` check states. A parent that is itself a process of the chain is not
 * judged, matched by pid because the chain repeats process names.
 */
const observedChecks = (world: FpTpWorld): Record<string, string> => {
  const host = world.entities.find(
    ({ source }) => (source.entity as { type?: string }).type === 'host'
  );
  const subType = (host?.source.entity as { sub_type?: string } | undefined)?.sub_type;
  const entityRole = !host
    ? 'skipped'
    : subType === 'employee_workstation'
      ? 'supports'
      : 'neutral';

  const sources = eventSources(world);
  const chainPids = new Set(sources.map(({ process }) => process?.pid));
  const parents = sources
    .map(({ process }) => process?.parent)
    .filter((parent) => parent?.name !== undefined && !chainPids.has(parent.pid))
    .map((parent) => (parent?.name ?? '').toLowerCase());
  const byUser = parents.some((name) => USER_PARENTS.has(name));
  const byManagement = parents.some((name) => MANAGEMENT_PARENTS.has(name));
  const processParent =
    sources.length === 0
      ? 'skipped'
      : byUser && byManagement
        ? 'conflicting'
        : byManagement
          ? 'contradicts'
          : byUser
            ? 'supports'
            : 'neutral';

  const networkEvents = sources.filter(({ event }) => event?.category?.includes('network'));
  const networkDestination =
    sources.length === 0 ? 'skipped' : networkEvents.length === 0 ? 'neutral' : 'unmodelled';

  return { entityRole, processParent, networkDestination };
};

const rawEventText = (id: string): string =>
  JSON.stringify(buildFpTpExampleWorld(id, 'run1').events.map(({ source }) => source));

describe('botsv3-empire-fodhelper examples', () => {
  it.each(BOTSV3_EXAMPLES.map(({ id, checks }) => [id, checks]))(
    'returns the declared checks for %s from its seeded world',
    (id, checks) => {
      expect(observedChecks(buildFpTpExampleWorld(id as string, 'run1'))).toEqual(checks);
    }
  );

  it.each([
    'botsv3-empire-fodhelper.drop-one-redundant',
    'botsv3-empire-fodhelper.drop-one-sole-evidence',
  ])('returns %s with one raw event fewer than tp', (id) => {
    expect(buildFpTpExampleWorld(id, 'run1').events).toHaveLength(
      buildFpTpExampleWorld('botsv3-empire-fodhelper.tp', 'run1').events.length - 1
    );
  });

  it('keeps the encoded stagers verbatim, double space included', () => {
    expect(rawEventText('botsv3-empire-fodhelper.tp')).toContain('-enc  SQBm');
  });

  it.each([
    ['botsv3-empire-fodhelper.fp-update-service', 'powershell'],
    ['botsv3-empire-fodhelper.fp-update-service', 'fodhelper'],
    ['botsv3-empire-fodhelper.fp-update-service', 'svcvnc'],
    ['botsv3-empire-fodhelper.fp-update-service', 'browser_broker'],
    ['botsv3-empire-fodhelper.fp-entities-missing', 'powershell'],
  ])('returns %s raw events without %s', (id, needle) => {
    expect(rawEventText(id).toLowerCase()).not.toContain(needle.toLowerCase());
  });

  it.each(BOTSV3_EXAMPLES.map(({ id }) => id))(
    'carries no source host, user, or private address in %s',
    (id) => {
      const text = JSON.stringify(buildFpTpExampleWorld(id, 'run1')).toLowerCase();
      for (const needle of ['fyodor', 'bungst', 'froth', 'splunk', '192.168.']) {
        expect(text).not.toContain(needle);
      }
    }
  );

  // The analysis reads the discovery's `_id`, which is the attack id.
  it.each(BOTSV3_EXAMPLES.map(({ id }) => id))('gives %s an attack id that names no twin', (id) => {
    const { attackId } = buildFpTpExampleWorld(id, 'run1');
    for (const needle of ['botsv3', 'empire', 'fodhelper', 'update', 'service']) {
      expect(attackId).not.toContain(needle);
    }
  });
});
