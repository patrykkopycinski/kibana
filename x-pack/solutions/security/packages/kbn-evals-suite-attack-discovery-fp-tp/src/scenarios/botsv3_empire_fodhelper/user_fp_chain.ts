/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { FpTpChainDefinition, FpTpChainParentProcess, FpTpChainProcess } from '../../world';

export const BOTSV3_USER_FP_HOST = 'LT-ENG-311';

export const BOTSV3_USER_FP_USER = 'd.mensah';

export const BOTSV3_USER_FP_ATTACK_ID = 'ad-fp-tp-lt-eng-311-attack';

/**
 * The Task Scheduler's service host on the source host. It starts a task's action in the
 * session of the account the task runs as, here the logged-on user.
 */
export const USER_SCHEDULER_SVCHOST_PARENT: FpTpChainParentProcess = {
  name: 'svchost.exe',
  pid: 1384,
  executable: 'C:\\Windows\\System32\\svchost.exe',
};

const taskhost = (pid: number): FpTpChainProcess => ({
  name: 'taskhostw.exe',
  pid,
  executable: 'C:\\Windows\\System32\\taskhostw.exe',
  commandLine: 'taskhostw.exe',
  parent: USER_SCHEDULER_SVCHOST_PARENT,
});

const RUNDLL32_SUSRUNTASK: FpTpChainProcess = {
  name: 'rundll32.exe',
  pid: 8292,
  executable: 'C:\\Windows\\System32\\rundll32.exe',
  commandLine: 'C:\\Windows\\system32\\rundll32.exe Startupscan.dll,SusRunTask',
  parent: USER_SCHEDULER_SVCHOST_PARENT,
};

/**
 * A false positive that runs in user context, replayed from the Sysmon events of a BOTSv3
 * host that shows no attacker activity. Over 26 minutes the Task Scheduler's service host
 * starts two `taskhostw.exe` task hosts and the startup-app scan (`rundll32.exe
 * Startupscan.dll,SusRunTask`), all as the logged-on user. Rules on `rundll32.exe` running a
 * DLL export and on repeated task hosts fire on it, and the discovery reads it as
 * scheduled-task persistence. The source host's feeds sync an hour later is left out: the
 * analysis window would not reach it.
 */
export const BOTSV3_USER_FP_CHAIN: FpTpChainDefinition = {
  key: 'botsv3-empire-fodhelper-user-tasks',
  host: { name: BOTSV3_USER_FP_HOST, os: { type: 'windows', name: 'Windows 10' } },
  user: { name: BOTSV3_USER_FP_USER, domain: 'AzureAD' },
  attack: {
    id: BOTSV3_USER_FP_ATTACK_ID,
    title: 'Scheduled tasks ran rundll32 with a DLL export in the user session',
    summaryMarkdown:
      'svchost.exe started taskhostw.exe twice and then rundll32.exe Startupscan.dll,SusRunTask, all in the session of the logged-on user.',
    detailsMarkdown: `On {{ host.name ${BOTSV3_USER_FP_HOST} }}, svchost.exe started two taskhostw.exe processes 20 minutes apart and, six minutes later, C:\\Windows\\system32\\rundll32.exe Startupscan.dll,SusRunTask as {{ user.name ${BOTSV3_USER_FP_USER} }}. rundll32.exe running a DLL export from a scheduled task can indicate proxy execution, and a task that keeps relaunching processes in the user session can indicate persistence.`,
    tactics: ['Defense Evasion', 'Persistence'],
  },
  events: [
    { key: 'taskhost-a', category: 'process', offsetSeconds: 0, process: taskhost(8084) },
    { key: 'taskhost-b', category: 'process', offsetSeconds: 1170, process: taskhost(6448) },
    {
      key: 'rundll32-susruntask',
      category: 'process',
      offsetSeconds: 1557,
      process: RUNDLL32_SUSRUNTASK,
    },
  ],
  stages: [
    {
      key: 'rundll32-export',
      ruleName: 'Rundll32 DLL Export Run from a Scheduled Task',
      severity: 'low',
      riskScore: 21,
      reason: 'svchost.exe started rundll32.exe Startupscan.dll,SusRunTask in the user session',
      eventKeys: ['rundll32-susruntask'],
    },
    {
      key: 'repeated-task-host',
      ruleName: 'Task Host Relaunched in the User Session',
      severity: 'low',
      riskScore: 21,
      reason: 'svchost.exe started taskhostw.exe twice in the user session within 20 minutes',
      eventKeys: ['taskhost-a', 'taskhost-b'],
    },
  ],
};
