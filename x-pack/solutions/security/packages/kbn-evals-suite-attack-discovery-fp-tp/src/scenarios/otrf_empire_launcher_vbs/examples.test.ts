/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { FpTpWorld } from '../../world';
import { buildFpTpExampleWorld } from '..';
import { OTRF_EXAMPLES } from './examples';

interface EventSource {
  readonly event?: { readonly category?: readonly string[] };
  readonly process?: {
    readonly pid?: number;
    readonly parent?: {
      readonly name?: string;
      readonly pid?: number;
      readonly command_line?: string;
    };
  };
  readonly destination?: { readonly domain?: string };
  readonly network?: { readonly protocol?: string };
}

const USER_PARENTS = new Set(['explorer.exe']);
const MANAGEMENT_PARENTS = new Set(['monitoringhost.exe', 'ccmexec.exe', 'agentexecutor.exe']);
const MANAGEMENT_DESTINATIONS = new Set([
  'scom-ms-01.corp.local',
  'nexusrules.officeapps.live.com',
]);

/** `svchost.exe` hosts many services; only the one hosting the Task Scheduler is a scheduler. */
const isSchedulerParent = (commandLine: string | undefined): boolean =>
  /\s-s Schedule$/.test(commandLine ?? '');

const eventSources = (world: FpTpWorld): EventSource[] =>
  world.events.map(({ source }) => source as EventSource);

/**
 * Reads each world check from the seeded evidence, independently of the declared labels.
 * A host with any role other than an employee workstation is neutral, as the workflow's
 * `entity_role` check states. A parent that is itself a process of the chain is not judged.
 * A destination that is not a vendor or management destination is unknown, so it supports.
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
    .filter((parent) => parent?.name !== undefined && !chainPids.has(parent.pid));
  const byUser = parents.some((parent) => USER_PARENTS.has((parent?.name ?? '').toLowerCase()));
  const byManagement = parents.some(
    (parent) =>
      MANAGEMENT_PARENTS.has((parent?.name ?? '').toLowerCase()) ||
      isSchedulerParent(parent?.command_line)
  );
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

  const domains = sources
    .filter(({ event }) => event?.category?.includes('network'))
    .map(({ destination }) => destination?.domain?.toLowerCase() ?? '');
  const managed = domains.filter((domain) => MANAGEMENT_DESTINATIONS.has(domain)).length;
  const networkDestination =
    sources.length === 0
      ? 'skipped'
      : domains.length === 0
        ? 'neutral'
        : managed === domains.length
          ? 'contradicts'
          : managed === 0
            ? 'supports'
            : 'conflicting';

  return { entityRole, processParent, networkDestination };
};

const rawEventText = (id: string): string =>
  JSON.stringify(buildFpTpExampleWorld(id, 'run1').events.map(({ source }) => source));

describe('otrf-empire-launcher-vbs examples', () => {
  it.each(OTRF_EXAMPLES.map(({ id, checks }) => [id, checks]))(
    'returns the declared checks for %s from its seeded world',
    (id, checks) => {
      expect(observedChecks(buildFpTpExampleWorld(id as string, 'run1'))).toEqual(checks);
    }
  );

  it.each([
    'otrf-empire-launcher-vbs.drop-one-redundant',
    'otrf-empire-launcher-vbs.drop-one-sole-evidence',
  ])('returns %s with one raw event fewer than tp', (id) => {
    expect(buildFpTpExampleWorld(id, 'run1').events).toHaveLength(
      buildFpTpExampleWorld('otrf-empire-launcher-vbs.tp', 'run1').events.length - 1
    );
  });

  it.each([
    ['otrf-empire-launcher-vbs.tp-service-launch', 'SYSTEM'],
    ['otrf-empire-launcher-vbs.fp-office-telemetry', 'j.whitfield-run1'],
  ])('runs every raw event of %s as %s', (id, userName) => {
    const names = buildFpTpExampleWorld(id, 'run1').events.map(
      ({ source }) => (source.user as { name?: string } | undefined)?.name
    );
    expect(new Set(names)).toEqual(new Set([userName]));
  });

  it('keeps the encoded stager verbatim, double space included', () => {
    expect(rawEventText('otrf-empire-launcher-vbs.tp')).toContain('-enc  SQBm');
    expect(rawEventText('otrf-empire-launcher-vbs.tp-service-launch')).toContain('-enc  SQBm');
  });

  it.each(['otrf-empire-launcher-vbs.tp', 'otrf-empire-launcher-vbs.tp-service-launch'])(
    'marks the callback of %s as plain HTTP, not TLS',
    (id) => {
      const network = eventSources(buildFpTpExampleWorld(id, 'run1'))
        .filter(({ event }) => event?.category?.includes('network'))
        .map(({ network: fields }) => fields?.protocol);
      expect(network).toEqual(['http']);
    }
  );

  it.each([
    ['otrf-empire-launcher-vbs.fp-monitoring-agent', 'powershell'],
    ['otrf-empire-launcher-vbs.fp-monitoring-agent', 'launcher'],
    ['otrf-empire-launcher-vbs.fp-monitoring-agent', 'explorer.exe'],
    ['otrf-empire-launcher-vbs.fp-monitoring-agent', '10.10.10.5'],
    ['otrf-empire-launcher-vbs.fp-entities-missing', 'wscript'],
    ['otrf-empire-launcher-vbs.fp-office-telemetry', 'powershell'],
    ['otrf-empire-launcher-vbs.fp-office-telemetry', '10.10.10.5'],
    ['otrf-empire-launcher-vbs.tp-service-launch', 'explorer.exe'],
  ])('returns %s raw events without %s', (id, needle) => {
    expect(rawEventText(id).toLowerCase()).not.toContain(needle.toLowerCase());
  });

  it.each(OTRF_EXAMPLES.map(({ id }) => id))(
    'carries no source host, user, domain, or lab address in %s',
    (id) => {
      const text = JSON.stringify(buildFpTpExampleWorld(id, 'run1')).toLowerCase();
      for (const needle of [
        'pgustavo',
        'sbeavers',
        'theshire',
        'workstation5',
        'workstation6',
        '172.18.',
      ]) {
        expect(text).not.toContain(needle);
      }
    }
  );

  // The analysis reads the discovery's `_id`, which is the attack id.
  it.each(OTRF_EXAMPLES.map(({ id }) => id))('gives %s an attack id that names no twin', (id) => {
    const { attackId } = buildFpTpExampleWorld(id, 'run1');
    for (const needle of [
      'otrf',
      'empire',
      'launcher',
      'monitoring',
      'agent',
      'service',
      'office',
      'telemetry',
    ]) {
      expect(attackId).not.toContain(needle);
    }
  });
});
