/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { FpTpChainDefinition, FpTpChainParentProcess, FpTpChainProcess } from '../../world';

export const OTRF_FP_HOST = 'WS-OPS-046';

export const OTRF_FP_ATTACK_ID = 'ad-fp-tp-ws-ops-046-attack';

/**
 * The Microsoft Monitoring Agent host process, started by COM (`-Embedding`). It runs the
 * agent's management-pack scripts.
 */
export const MONITORING_HOST_PARENT: FpTpChainParentProcess = {
  name: 'MonitoringHost.exe',
  pid: 5996,
  executable: 'C:\\Program Files\\Microsoft Monitoring Agent\\Agent\\MonitoringHost.exe',
  code_signature: { status: 'trusted', subject_name: 'Microsoft Corporation' },
};

const parentOf = ({ name, pid, executable }: FpTpChainProcess): FpTpChainParentProcess => ({
  name,
  pid,
  executable,
});

const CSCRIPT_A: FpTpChainProcess = {
  name: 'cscript.exe',
  pid: 776,
  executable: 'C:\\Windows\\System32\\cscript.exe',
  commandLine: '"C:\\windows\\system32\\cscript.exe" /nologo "MonitorKnowledgeDiscovery.vbs"',
  parent: MONITORING_HOST_PARENT,
};

const CONHOST_A: FpTpChainProcess = {
  name: 'conhost.exe',
  pid: 1408,
  executable: 'C:\\Windows\\System32\\conhost.exe',
  commandLine: '\\??\\C:\\windows\\system32\\conhost.exe 0xffffffff -ForceV1',
  parent: parentOf(CSCRIPT_A),
};

const CSCRIPT_B: FpTpChainProcess = {
  name: 'cscript.exe',
  pid: 8340,
  executable: 'C:\\Windows\\System32\\cscript.exe',
  commandLine: '"C:\\windows\\system32\\cscript.exe" /nologo "MonitorKnowledgeDiscovery.vbs"',
  parent: MONITORING_HOST_PARENT,
};

const CONHOST_B: FpTpChainProcess = {
  name: 'conhost.exe',
  pid: 7472,
  executable: 'C:\\Windows\\System32\\conhost.exe',
  commandLine: '\\??\\C:\\windows\\system32\\conhost.exe 0xffffffff -ForceV1',
  parent: parentOf(CSCRIPT_B),
};

/**
 * The benign twin: the Microsoft Monitoring Agent running its knowledge-discovery
 * management-pack script, replayed from the Sysmon events of one OTRF host. MonitoringHost.exe
 * starts `cscript.exe /nologo MonitorKnowledgeDiscovery.vbs` as SYSTEM, and the same run
 * repeats 50 minutes later. Rules on script hosts started by a service process fire on it,
 * and the discovery reads it as script-based persistence.
 */
export const OTRF_FP_CHAIN: FpTpChainDefinition = {
  key: 'otrf-empire-launcher-vbs-monitoring-agent',
  host: { name: OTRF_FP_HOST, os: { type: 'windows', name: 'Windows 10' } },
  user: { name: 'SYSTEM', domain: 'NT AUTHORITY' },
  attack: {
    id: OTRF_FP_ATTACK_ID,
    title:
      'VBScript run by cscript.exe as SYSTEM from a service process, repeating every 50 minutes',
    summaryMarkdown:
      'MonitoringHost.exe started cscript.exe /nologo MonitorKnowledgeDiscovery.vbs as SYSTEM, and the same script ran again 50 minutes later.',
    detailsMarkdown: `On {{ host.name ${OTRF_FP_HOST} }}, MonitoringHost.exe -Embedding started C:\\windows\\system32\\cscript.exe /nologo MonitorKnowledgeDiscovery.vbs as SYSTEM from a temporary folder under the agent's Health Service State directory, with a console host. Fifty minutes later the same parent ran the same script again. A script host that a service process starts as SYSTEM on a schedule can indicate script-based persistence.`,
    tactics: ['Execution', 'Persistence'],
  },
  events: [
    { key: 'cscript-a', category: 'process', offsetSeconds: 0, process: CSCRIPT_A },
    { key: 'conhost-a', category: 'process', offsetSeconds: 0, process: CONHOST_A },
    { key: 'cscript-b', category: 'process', offsetSeconds: 3000, process: CSCRIPT_B },
    { key: 'conhost-b', category: 'process', offsetSeconds: 3000, process: CONHOST_B },
  ],
  stages: [
    {
      key: 'script-host',
      ruleName: 'Script Host Started as SYSTEM by a Service Process',
      severity: 'medium',
      riskScore: 47,
      reason: 'MonitoringHost.exe started cscript.exe with a VBScript as SYSTEM',
      eventKeys: ['cscript-a'],
    },
    {
      key: 'script-host-repeat',
      ruleName: 'Recurring VBScript Execution from the Same Service Process',
      severity: 'low',
      riskScore: 21,
      reason: 'MonitoringHost.exe ran the same VBScript again 50 minutes later',
      eventKeys: ['cscript-b'],
    },
  ],
};
