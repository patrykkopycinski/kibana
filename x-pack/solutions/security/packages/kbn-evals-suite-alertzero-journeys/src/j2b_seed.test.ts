/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { ATTACK_HOST, j2bSeed, OTHER_HOST } from './j2b_seed';

const FORBIDDEN = [
  'malicious',
  'true positive',
  'benign',
  'test',
  'seeded',
  'scripted',
  'investigated',
  'decoy',
];

describe('j2bSeed', () => {
  const seed = j2bSeed('2b6f0c1e-9d3a-4e57-8a11-c4f7d20b5e96');
  const ki = seed.knowledgeIndicator({ spaceId: 'eval-j2b-1', investigationId: 'conversation-1' });
  const alerts = [...seed.detectionAlerts('eval-j2b-1'), seed.attackDiscoveryAlert('eval-j2b-1')];

  it('carries no string that gives the model the answer', () => {
    // The handoff's own classification is part of the product's indicator, so it stays.
    const { classification, ...attributes } = ki.document.attributes as Record<string, unknown>;
    expect(classification).toBe('true_positive');
    const read = [seed.investigationTitle, seed.events, alerts, { ...ki.document, attributes }];
    const text = JSON.stringify(read).toLowerCase().replace(/[_-]/g, ' ');
    expect(FORBIDDEN.filter((word) => text.includes(word))).toStrictEqual([]);
  });

  it('puts the attack on one host and only ordinary activity on the other', () => {
    const onHost = (name: string) =>
      seed.events.filter(({ document }) => document['host.name'] === name);
    expect(onHost(ATTACK_HOST).length).toBeGreaterThan(onHost(OTHER_HOST).length);
    expect(onHost(OTHER_HOST).length).toBeGreaterThan(0);
    expect(JSON.stringify(onHost(OTHER_HOST))).not.toContain(seed.agentIds.attack);
    expect(JSON.stringify(alerts)).not.toContain(OTHER_HOST);
    expect(new Set(seed.events.map(({ id }) => id)).size).toBe(seed.events.length);
  });

  it('gives each process its own entity id', () => {
    const processes = new Set(
      seed.events.map(
        ({ document }) => `${document['host.name']}:${String(document['process.pid'])}`
      )
    );
    const entities = new Set(seed.events.map(({ document }) => document['process.entity_id']));
    expect(entities.size).toBe(processes.size);
  });

  it('has the telemetry the forensic queries read, in all four streams', () => {
    const streams = new Set(seed.events.map(({ index }) => index));
    expect([...streams].sort()).toStrictEqual(
      ['file', 'network', 'process', 'registry'].map((c) => `logs-endpoint.events.${c}-default`)
    );
    const fields = new Set(seed.events.flatMap(({ document }) => Object.keys(document)));
    for (const field of [
      'process.hash.sha256',
      'process.executable',
      'process.command_line',
      'process.parent.name',
      'destination.ip',
      'destination.domain',
      'registry.path',
      'file.path',
      'user.name',
      'event.action',
    ]) {
      expect(fields).toContain(field);
    }
  });

  it('writes the fields the workflow reads the incident from', () => {
    const { document } = seed.attackDiscoveryAlert('eval-j2b-1');
    for (const field of ['title', 'summary_markdown', 'details_markdown']) {
      expect(document[`kibana.alert.attack_discovery.${field}_with_replacements`]).toBeTruthy();
    }
  });

  it('links each process to its parent by entity id, pid and command line', () => {
    const own = new Map(
      seed.events.map(({ document }) => [document['process.entity_id'], document])
    );
    const linked = seed.events.filter(({ document }) =>
      own.has(document['process.parent.entity_id'])
    );
    expect(linked.map(({ document }) => document['process.name'])).toEqual(
      expect.arrayContaining(['powershell.exe', 'AcroSvc.exe', 'rundll32.exe', 'git.exe'])
    );
    for (const { document } of seed.events) {
      for (const field of ['name', 'executable', 'pid', 'command_line', 'entity_id']) {
        expect(document[`process.parent.${field}`]).toBeTruthy();
      }
    }
    for (const { document } of linked) {
      expect(own.get(document['process.parent.entity_id'])).toMatchObject({
        'process.pid': document['process.parent.pid'],
        'process.command_line': document['process.parent.command_line'],
        'host.name': document['host.name'],
      });
    }
  });

  it('offers only the attacked host to select processes from', () => {
    expect(seed.attackProcesses.pids).toContain(7284);
    expect(seed.attackProcesses.pids).not.toContain(5108);
  });

  it('cites alerts that exist and hands off the Attack Discovery it seeded', () => {
    const discovery = seed.attackDiscoveryAlert('eval-j2b-1').document;
    expect(discovery['kibana.alert.attack_discovery.alert_ids']).toStrictEqual(
      seed.detectionAlerts('eval-j2b-1').map(({ id }) => id)
    );
    expect(ki.document.attributes).toMatchObject({
      status: 'pending',
      space_id: 'eval-j2b-1',
      investigation_id: 'conversation-1',
      attack_discovery_alert_id: seed.attackDiscoveryAlertId,
    });
  });
});
