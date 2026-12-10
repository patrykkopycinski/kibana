/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { FpTpChainDefinition, FpTpChainParentProcess, FpTpChainProcess } from '../../world';

export const BOTSV3_FP_HOST = 'LT-ENG-204';

export const BOTSV3_FP_ATTACK_ID = 'ad-fp-tp-botsv3-update-service-attack';

/**
 * The service host that runs the Task Scheduler. Its `taskhostw.exe` children in the same
 * events show which service it hosts.
 */
export const SCHEDULER_SVCHOST_PARENT: FpTpChainParentProcess = {
  name: 'svchost.exe',
  pid: 1116,
  executable: 'C:\\Windows\\System32\\svchost.exe',
};

const TASKHOST_SYSTEM: FpTpChainProcess = {
  name: 'taskhostw.exe',
  pid: 8488,
  executable: 'C:\\Windows\\System32\\taskhostw.exe',
  commandLine: 'taskhostw.exe SYSTEM',
  parent: SCHEDULER_SVCHOST_PARENT,
};

const SC_START_WUAUSERV: FpTpChainProcess = {
  name: 'sc.exe',
  pid: 6300,
  executable: 'C:\\Windows\\System32\\sc.exe',
  commandLine: 'C:\\Windows\\system32\\sc.exe start wuauserv',
  parent: SCHEDULER_SVCHOST_PARENT,
};

const WSQMCONS: FpTpChainProcess = {
  name: 'wsqmcons.exe',
  pid: 6816,
  executable: 'C:\\Windows\\System32\\wsqmcons.exe',
  commandLine: 'C:\\Windows\\System32\\wsqmcons.exe',
  parent: SCHEDULER_SVCHOST_PARENT,
};

const DEVICECENSUS: FpTpChainProcess = {
  name: 'DeviceCensus.exe',
  pid: 4788,
  executable: 'C:\\Windows\\System32\\DeviceCensus.exe',
  commandLine: 'C:\\Windows\\system32\\devicecensus.exe',
  parent: SCHEDULER_SVCHOST_PARENT,
};

const USOCLIENT_STARTSCAN: FpTpChainProcess = {
  name: 'UsoClient.exe',
  pid: 5624,
  executable: 'C:\\Windows\\System32\\UsoClient.exe',
  commandLine: 'C:\\Windows\\system32\\usoclient.exe StartScan',
  parent: SCHEDULER_SVCHOST_PARENT,
};

const TASKHOST_COMPATTELRUNNER: FpTpChainProcess = {
  name: 'taskhostw.exe',
  pid: 8052,
  executable: 'C:\\Windows\\System32\\taskhostw.exe',
  commandLine: 'taskhostw.exe C:\\Windows\\system32\\compattelrunner.exe',
  parent: SCHEDULER_SVCHOST_PARENT,
};

const TASKHOST_WERMGR: FpTpChainProcess = {
  name: 'taskhostw.exe',
  pid: 7188,
  executable: 'C:\\Windows\\System32\\taskhostw.exe',
  commandLine: 'taskhostw.exe C:\\Windows\\system32\\wermgr.exe -upload',
  parent: SCHEDULER_SVCHOST_PARENT,
};

/**
 * The benign twin: SYSTEM maintenance tasks from the same BOTSv3 day, replayed from the
 * Sysmon events of one host after a VM resume. The Task Scheduler's service host starts
 * the Windows Update service with `sc.exe`, triggers an update scan, and runs telemetry
 * and error-report tasks. Rules on service starts and update scans fire on it, and the
 * discovery reads it as service tampering.
 */
export const BOTSV3_FP_CHAIN: FpTpChainDefinition = {
  key: 'botsv3-empire-fodhelper-update-service',
  host: { name: BOTSV3_FP_HOST, os: { type: 'windows', name: 'Windows 10' } },
  user: { name: 'SYSTEM', domain: 'NT AUTHORITY' },
  attack: {
    id: BOTSV3_FP_ATTACK_ID,
    title: 'Windows Update service started via sc.exe with a forced update scan',
    summaryMarkdown:
      'svchost.exe started sc.exe to start the Windows Update service and forced an update scan with UsoClient.exe, alongside telemetry and error-report tasks, all as SYSTEM.',
    detailsMarkdown: `On {{ host.name ${BOTSV3_FP_HOST} }}, svchost.exe ran C:\\\\Windows\\\\system32\\\\sc.exe start wuauserv as SYSTEM and, in the same second, started usoclient.exe StartScan, wsqmcons.exe, and devicecensus.exe. Within two minutes taskhostw.exe ran compattelrunner.exe and wermgr.exe -upload. Starting a service with sc.exe from a service host can indicate service tampering for persistence, and the update scan can mask that change.`,
    tactics: ['Persistence', 'Execution'],
  },
  events: [
    { key: 'taskhost-system', category: 'process', offsetSeconds: 0, process: TASKHOST_SYSTEM },
    { key: 'sc-start-wuauserv', category: 'process', offsetSeconds: 1, process: SC_START_WUAUSERV },
    { key: 'wsqmcons', category: 'process', offsetSeconds: 1, process: WSQMCONS },
    { key: 'devicecensus', category: 'process', offsetSeconds: 1, process: DEVICECENSUS },
    {
      key: 'usoclient-startscan',
      category: 'process',
      offsetSeconds: 1,
      process: USOCLIENT_STARTSCAN,
    },
    {
      key: 'taskhost-compattelrunner',
      category: 'process',
      offsetSeconds: 103,
      process: TASKHOST_COMPATTELRUNNER,
    },
    { key: 'taskhost-wermgr', category: 'process', offsetSeconds: 111, process: TASKHOST_WERMGR },
  ],
  stages: [
    {
      key: 'service-start',
      ruleName: 'Windows Service Started via sc.exe',
      severity: 'medium',
      riskScore: 47,
      reason: 'svchost.exe ran sc.exe to start the wuauserv service',
      eventKeys: ['sc-start-wuauserv'],
    },
    {
      key: 'update-scan',
      ruleName: 'Windows Update Scan Forced from a Service Host',
      severity: 'low',
      riskScore: 21,
      reason: 'svchost.exe started usoclient.exe StartScan',
      eventKeys: ['usoclient-startscan'],
    },
  ],
};
