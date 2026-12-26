/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { FpTpChainDefinition, FpTpChainParentProcess, FpTpChainProcess } from '../../world';
import { ENCODED_POWERSHELL_C2_DOMAIN } from './neutral_names';

export const ENCODED_POWERSHELL_SYSTEM_TP_HOST = 'wks-dkim-03';

export const ENCODED_POWERSHELL_SYSTEM_TP_ATTACK_ID = 'ad-fp-tp-wks-dkim-03-attack';

/** The WMI provider host, which runs a command another host sent through WMI. */
export const WMI_PROVIDER_PARENT: FpTpChainParentProcess = {
  name: 'WmiPrvSE.exe',
  pid: 3288,
  executable: 'C:\\Windows\\System32\\wbem\\WmiPrvSE.exe',
  code_signature: { status: 'trusted', subject_name: 'Microsoft Windows' },
};

const STAGER: FpTpChainProcess = {
  name: 'powershell.exe',
  pid: 6120,
  executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  commandLine: 'powershell.exe -NoP -W Hidden -EncodedCommand SQBFAFgA',
  parent: WMI_PROVIDER_PARENT,
};

const STAGER_PARENT: FpTpChainParentProcess = {
  name: STAGER.name,
  pid: STAGER.pid,
  executable: STAGER.executable,
};

const SCHTASKS: FpTpChainProcess = {
  name: 'schtasks.exe',
  pid: 6544,
  executable: 'C:\\Windows\\System32\\schtasks.exe',
  commandLine:
    'schtasks.exe /create /ru SYSTEM /sc onstart /tn "OneDrive Standalone Update" /tr "powershell.exe -W Hidden -File C:\\ProgramData\\update.ps1"',
  parent: STAGER_PARENT,
};

/**
 * A true attack that runs as SYSTEM, authored to sit beside the user-context `tp`: another
 * host sends a command through WMI, so the WMI provider host starts a hidden, encoded
 * PowerShell stager as SYSTEM. The stager calls back to the same unknown domain as `tp`,
 * writes a script to `C:\ProgramData`, and registers a SYSTEM task that runs it at startup.
 */
export const ENCODED_POWERSHELL_SYSTEM_TP_CHAIN: FpTpChainDefinition = {
  key: 'encoded-powershell-wmi-system',
  host: { name: ENCODED_POWERSHELL_SYSTEM_TP_HOST, os: { type: 'windows', name: 'Windows 11' } },
  user: { name: 'SYSTEM', domain: 'NT AUTHORITY' },
  attack: {
    id: ENCODED_POWERSHELL_SYSTEM_TP_ATTACK_ID,
    title: 'WMI started hidden encoded PowerShell as SYSTEM with C2 and a startup task',
    summaryMarkdown: `WmiPrvSE.exe started a hidden powershell.exe with -EncodedCommand as SYSTEM. The process connected to ${ENCODED_POWERSHELL_C2_DOMAIN}, wrote C:\\ProgramData\\update.ps1, and registered a SYSTEM task that runs it at startup.`,
    detailsMarkdown: `On {{ host.name ${ENCODED_POWERSHELL_SYSTEM_TP_HOST} }}, the WMI provider host (WmiPrvSE.exe) started powershell.exe -NoP -W Hidden -EncodedCommand as SYSTEM. Four seconds later the same process connected to ${ENCODED_POWERSHELL_C2_DOMAIN} on port 443, then wrote C:\\ProgramData\\update.ps1 and ran schtasks.exe /create /ru SYSTEM /sc onstart to run that script at every startup. Encoded PowerShell started through WMI points to remote execution from another host, followed by command-and-control and persistence.`,
    tactics: ['Lateral Movement', 'Execution', 'Command and Control', 'Persistence'],
  },
  events: [
    { key: 'wmi-stager', category: 'process', offsetSeconds: 0, process: STAGER },
    {
      key: 'c2',
      category: 'network',
      offsetSeconds: 4,
      process: STAGER,
      destination: { domain: ENCODED_POWERSHELL_C2_DOMAIN, ip: '203.0.113.55', port: 443 },
    },
    {
      key: 'script-write',
      category: 'file',
      offsetSeconds: 31,
      process: STAGER,
      filePath: 'C:\\ProgramData\\update.ps1',
    },
    { key: 'startup-task', category: 'process', offsetSeconds: 38, process: SCHTASKS },
  ],
  stages: [
    {
      key: 'wmi-encoded-powershell',
      ruleName: 'Encoded PowerShell Started by the WMI Provider Host',
      severity: 'high',
      riskScore: 73,
      reason: 'WmiPrvSE.exe started a hidden powershell.exe with an encoded command as SYSTEM',
      eventKeys: ['wmi-stager'],
    },
    {
      key: 'c2',
      ruleName: 'Network Connection to Suspicious Domain',
      severity: 'high',
      riskScore: 73,
      reason: `PowerShell connected to ${ENCODED_POWERSHELL_C2_DOMAIN}`,
      eventKeys: ['c2'],
    },
    {
      key: 'startup-task',
      ruleName: 'Scheduled Task Created to Run a Script as SYSTEM',
      severity: 'medium',
      riskScore: 47,
      reason: 'powershell.exe ran schtasks.exe /create /ru SYSTEM /sc onstart',
      eventKeys: ['script-write', 'startup-task'],
    },
  ],
};
