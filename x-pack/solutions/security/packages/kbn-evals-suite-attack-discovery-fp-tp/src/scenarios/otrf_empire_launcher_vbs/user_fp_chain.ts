/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { FpTpChainDefinition, FpTpChainParentProcess, FpTpChainProcess } from '../../world';

export const OTRF_USER_FP_HOST = 'WS-OPS-052';

export const OTRF_USER_FP_USER = 'j.whitfield';

export const OTRF_USER_FP_ATTACK_ID = 'ad-fp-tp-ws-ops-052-attack';

export const OFFICE_ENDPOINT_IP = '52.109.8.20';

/**
 * The Task Scheduler service. It starts a task's action in the session of the account the task
 * runs as, here the logged-on user.
 */
export const SCHEDULE_PARENT: FpTpChainParentProcess = {
  name: 'svchost.exe',
  pid: 1184,
  executable: 'C:\\Windows\\System32\\svchost.exe',
};

/** The Task Scheduler service's own command line, which names the service it hosts. */
export const SCHEDULE_PARENT_COMMAND_LINE =
  'C:\\windows\\system32\\svchost.exe -k netsvcs -p -s Schedule';

const MSOIA: FpTpChainProcess = {
  name: 'msoia.exe',
  pid: 5004,
  executable: 'C:\\Program Files (x86)\\Microsoft Office\\root\\Office16\\msoia.exe',
  commandLine: '"C:\\Program Files (x86)\\Microsoft Office\\root\\Office16\\msoia.exe" scan upload',
  parent: SCHEDULE_PARENT,
};

/**
 * A false positive that runs in user context: the Office Telemetry Dashboard agent, replayed from
 * the Sysmon events of one OTRF host. The Task Scheduler service starts `msoia.exe scan upload`
 * as the logged-on user, at medium integrity; 16 seconds later the agent resolves an Office
 * endpoint and connects to it on 443 twice. Rules on a scheduled binary that uploads soon after
 * it starts fire on it, and the discovery reads it as collection and exfiltration.
 */
export const OTRF_USER_FP_CHAIN: FpTpChainDefinition = {
  key: 'otrf-empire-launcher-vbs-office-telemetry',
  host: { name: OTRF_USER_FP_HOST, os: { type: 'windows', name: 'Windows 10' } },
  user: { name: OTRF_USER_FP_USER, domain: 'CORP' },
  attack: {
    id: OTRF_USER_FP_ATTACK_ID,
    title:
      'Scheduled binary ran a scan-and-upload command in the user session and sent data out over TLS',
    summaryMarkdown:
      'A scheduled task started msoia.exe scan upload as the logged-on user, and the process connected twice to 52.109.8.20 on port 443 16 seconds later.',
    detailsMarkdown: `On {{ host.name ${OTRF_USER_FP_HOST} }}, a scheduled task started C:\\Program Files (x86)\\Microsoft Office\\root\\Office16\\msoia.exe with the arguments scan upload in the session of {{ user.name ${OTRF_USER_FP_USER} }}. Sixteen seconds later the process opened two connections to ${OFFICE_ENDPOINT_IP} on port 443. A scheduled binary that scans the host and uploads soon after it starts can indicate collection followed by exfiltration.`,
    tactics: ['Collection', 'Exfiltration'],
  },
  events: [
    { key: 'msoia', category: 'process', offsetSeconds: 0, process: MSOIA },
    {
      key: 'upload-a',
      category: 'network',
      offsetSeconds: 16,
      process: MSOIA,
      destination: { domain: 'nexusrules.officeapps.live.com', ip: OFFICE_ENDPOINT_IP, port: 443 },
    },
    {
      key: 'upload-b',
      category: 'network',
      offsetSeconds: 16,
      process: MSOIA,
      destination: { domain: 'nexusrules.officeapps.live.com', ip: OFFICE_ENDPOINT_IP, port: 443 },
    },
  ],
  stages: [
    {
      key: 'scheduled-scan',
      ruleName: 'Scheduled Task Ran a Scan-and-Upload Command in a User Session',
      severity: 'low',
      riskScore: 21,
      reason: 'The Task Scheduler service started msoia.exe scan upload as the logged-on user',
      eventKeys: ['msoia'],
    },
    {
      key: 'upload',
      ruleName: 'Outbound TLS Connection Shortly After a Scheduled Scan',
      severity: 'medium',
      riskScore: 47,
      reason: 'msoia.exe connected to 52.109.8.20 on port 443 16 seconds after it started',
      eventKeys: ['upload-a', 'upload-b'],
    },
  ],
};
