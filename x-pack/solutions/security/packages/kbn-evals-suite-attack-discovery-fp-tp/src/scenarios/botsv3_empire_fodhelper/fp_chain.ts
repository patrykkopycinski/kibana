/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { FpTpChainDefinition, FpTpChainParentProcess, FpTpChainProcess } from '../../world';

export const BOTSV3_FP_HOST = 'LT-ENG-204';

export const BOTSV3_FP_ATTACK_ID = 'ad-fp-tp-lt-eng-204-attack';

/** The Task Scheduler service's own command line, which names the service it hosts. */
export const SCHEDULER_PARENT_COMMAND_LINE =
  'c:\\windows\\system32\\svchost.exe -k netsvcs -p -s Schedule';

/** The service host that runs the Task Scheduler on the source host. */
export const SCHEDULER_SVCHOST_PARENT: FpTpChainParentProcess = {
  name: 'svchost.exe',
  pid: 1480,
  executable: 'C:\\Windows\\System32\\svchost.exe',
};

const TASKHOST_SYSTEM: FpTpChainProcess = {
  name: 'taskhostw.exe',
  pid: 5092,
  executable: 'C:\\Windows\\System32\\taskhostw.exe',
  commandLine: 'taskhostw.exe SYSTEM',
  parent: SCHEDULER_SVCHOST_PARENT,
};

const TZSYNC: FpTpChainProcess = {
  name: 'tzsync.exe',
  pid: 4668,
  executable: 'C:\\Windows\\System32\\tzsync.exe',
  commandLine: 'C:\\Windows\\system32\\tzsync.exe',
  parent: SCHEDULER_SVCHOST_PARENT,
};

const RUNDLL32_CLEANUP: FpTpChainProcess = {
  name: 'rundll32.exe',
  pid: 12260,
  executable: 'C:\\Windows\\System32\\rundll32.exe',
  commandLine:
    'C:\\Windows\\system32\\rundll32.exe Windows.Storage.ApplicationData.dll,CleanupTemporaryState',
  parent: SCHEDULER_SVCHOST_PARENT,
};

const DEFRAG: FpTpChainProcess = {
  name: 'Defrag.exe',
  pid: 12876,
  executable: 'C:\\Windows\\System32\\Defrag.exe',
  commandLine: 'C:\\Windows\\system32\\defrag.exe -c -h -o -$',
  parent: SCHEDULER_SVCHOST_PARENT,
};

const TASKHOST: FpTpChainProcess = {
  name: 'taskhostw.exe',
  pid: 12752,
  executable: 'C:\\Windows\\System32\\taskhostw.exe',
  commandLine: 'taskhostw.exe',
  parent: SCHEDULER_SVCHOST_PARENT,
};

const SC_START_WUAUSERV: FpTpChainProcess = {
  name: 'sc.exe',
  pid: 6160,
  executable: 'C:\\Windows\\System32\\sc.exe',
  commandLine: 'C:\\Windows\\system32\\sc.exe start wuauserv',
  parent: SCHEDULER_SVCHOST_PARENT,
};

/**
 * The benign twin: SYSTEM maintenance tasks from the same BOTSv3 day, replayed from the
 * Sysmon events of one host that shows no attacker activity. The Task Scheduler's service
 * host runs a time-zone sync, a storage cleanup through `rundll32.exe`, and a defrag pass,
 * then six minutes later starts the Windows Update service with `sc.exe`. Rules on
 * `rundll32.exe` and on service starts fire on it, and the discovery reads it as service
 * tampering.
 */
export const BOTSV3_FP_CHAIN: FpTpChainDefinition = {
  key: 'botsv3-empire-fodhelper-update-service',
  host: { name: BOTSV3_FP_HOST, os: { type: 'windows', name: 'Windows 10' } },
  user: { name: 'SYSTEM', domain: 'NT AUTHORITY' },
  attack: {
    id: BOTSV3_FP_ATTACK_ID,
    title: 'rundll32 run from a service host, then the Windows Update service started via sc.exe',
    summaryMarkdown:
      'svchost.exe started rundll32.exe with a DLL export, defrag.exe and tzsync.exe, and six minutes later started sc.exe to start the Windows Update service, all as SYSTEM.',
    detailsMarkdown: `On {{ host.name ${BOTSV3_FP_HOST} }}, svchost.exe started C:\\Windows\\system32\\rundll32.exe Windows.Storage.ApplicationData.dll,CleanupTemporaryState as SYSTEM and, in the same second, defrag.exe -c -h -o and tzsync.exe. Six minutes later the same svchost.exe ran C:\\Windows\\system32\\sc.exe start wuauserv. rundll32.exe running a DLL export from a service host can indicate proxy execution, and starting a service with sc.exe can indicate service tampering for persistence.`,
    tactics: ['Defense Evasion', 'Persistence'],
  },
  events: [
    { key: 'taskhost-system', category: 'process', offsetSeconds: 0, process: TASKHOST_SYSTEM },
    { key: 'tzsync', category: 'process', offsetSeconds: 8, process: TZSYNC },
    { key: 'rundll32-cleanup', category: 'process', offsetSeconds: 8, process: RUNDLL32_CLEANUP },
    { key: 'defrag', category: 'process', offsetSeconds: 8, process: DEFRAG },
    { key: 'taskhost', category: 'process', offsetSeconds: 8, process: TASKHOST },
    {
      key: 'sc-start-wuauserv',
      category: 'process',
      offsetSeconds: 368,
      process: SC_START_WUAUSERV,
    },
  ],
  stages: [
    {
      key: 'rundll32-export',
      ruleName: 'Rundll32 DLL Export Run from a Service Host',
      severity: 'low',
      riskScore: 21,
      reason: 'svchost.exe started rundll32.exe with a DLL export as SYSTEM',
      eventKeys: ['rundll32-cleanup'],
    },
    {
      key: 'service-start',
      ruleName: 'Windows Service Started via sc.exe',
      severity: 'medium',
      riskScore: 47,
      reason: 'svchost.exe ran sc.exe to start the wuauserv service',
      eventKeys: ['sc-start-wuauserv'],
    },
  ],
};
