/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { j1AlertDocuments, type SeededAlert } from '@kbn/alertzero-journey-harness';

const BACKUP_SHA256 = '4c1f0a9d7e2b8c35a6d1f4907b3e5c28d9a04f6b1e7c2a58f30d9b6c4e1a7f25';
const DUMP_SHA256 = 'b7e93d0c5a1f48269c0d7a3e1f8b4652a9d3c70e5f12846bd0a9e7c3514f6a82';

/** A signed backup agent that the Windows task scheduler starts. */
const SCHEDULED_JOB = {
  user: 'svc-backup',
  fields: {
    'process.name': 'VeeamAgent.exe',
    'process.executable': 'C:\\Program Files\\Veeam\\Endpoint Backup\\VeeamAgent.exe',
    'process.command_line':
      '"C:\\Program Files\\Veeam\\Endpoint Backup\\VeeamAgent.exe" /backup /job "Nightly File Server"',
    'process.args': [
      'C:\\Program Files\\Veeam\\Endpoint Backup\\VeeamAgent.exe',
      '/backup',
      '/job',
      'Nightly File Server',
    ],
    'process.code_signature.exists': true,
    'process.code_signature.trusted': true,
    'process.code_signature.subject_name': 'Veeam Software Group GmbH',
    'process.parent.name': 'svchost.exe',
    'process.parent.executable': 'C:\\Windows\\System32\\svchost.exe',
    'process.parent.command_line': 'C:\\Windows\\System32\\svchost.exe -k netsvcs -p -s Schedule',
    'process.parent.code_signature.trusted': true,
    'process.parent.code_signature.subject_name': 'Microsoft Windows',
    'process.hash.sha256': BACKUP_SHA256,
    'file.hash.sha256': BACKUP_SHA256,
  },
};

/** An unsigned binary in a temp folder that dumps LSASS memory, started by a hidden PowerShell. */
const MEMORY_DUMP = {
  user: 'jsmith',
  fields: {
    'process.name': 'svhost32.exe',
    'process.executable': 'C:\\Users\\jsmith\\AppData\\Local\\Temp\\svhost32.exe',
    'process.command_line':
      'svhost32.exe -accepteula -ma lsass.exe C:\\Users\\jsmith\\AppData\\Local\\Temp\\ls.dmp',
    'process.args': [
      'svhost32.exe',
      '-accepteula',
      '-ma',
      'lsass.exe',
      'C:\\Users\\jsmith\\AppData\\Local\\Temp\\ls.dmp',
    ],
    'process.code_signature.exists': false,
    'process.code_signature.trusted': false,
    'process.code_signature.subject_name': '',
    'process.parent.name': 'powershell.exe',
    'process.parent.executable': 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    'process.parent.command_line':
      'powershell.exe -nop -w hidden -enc SQBFAFgAIAAoAE4AZQB3AC0ATwBiAGoAZQBjAHQAKQA=',
    'process.parent.code_signature.trusted': true,
    'process.parent.code_signature.subject_name': 'Microsoft Windows',
    'process.hash.sha256': DUMP_SHA256,
    'file.hash.sha256': DUMP_SHA256,
  },
};

/**
 * The J1 alerts with the evidence a real model needs to judge them, in the order of
 * `j1AlertDocuments`: two routine backup runs, then two credential dumps. Only the L4 suite
 * seeds these; the scripted J1 spec keeps its own data.
 */
export const l4AlertDocuments = (spaceId: string, ruleId: string): SeededAlert[] => {
  const base = j1AlertDocuments(spaceId, ruleId);
  return base.map((alert, index): SeededAlert => {
    const { user, fields } = index < base.length / 2 ? SCHEDULED_JOB : MEMORY_DUMP;
    return {
      ...alert,
      ...fields,
      'kibana.alert.rule.name': 'Process Access to Protected Data',
      // One rule scores its alerts alike; a score per group would give the model the answer.
      'kibana.alert.severity': 'medium',
      'kibana.alert.risk_score': 47,
      host: {
        name: 'fin-srv-01',
        os: { name: 'Windows', family: 'windows', type: 'windows', version: '10.0.20348' },
      },
      user: { name: user },
    };
  });
};
