/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { AiSliceItem, AiSliceLabel, AiSliceFolder, AtlasTechniqueId } from './types';

/**
 * The labelled data is splunk/attack_data (Apache License 2.0) at this commit; items point into it by
 * timestamp, row, record or line and copy none of its content.
 */
export const AI_SLICE_SOURCE = {
  repository: 'https://github.com/splunk/attack_data',
  commit: '6bb3c1b8aaf0023cc8bda4d6db8e6e7aab3ea85f',
  license: 'Apache-2.0',
  datasetRoot: 'datasets',
} as const;

const MCP_LOG = 'mcp/mcp.log';
const M365_PROMPTS = 'm365_copilot/copilot_prompt_logs.csv';
const M365_ACCESS = 'm365_copilot/m365_copilot_access.log';
const OLLAMA_SERVER = 'ollama/server.log';
const OLLAMA_APP = 'ollama/app.log';
const bedrockFile = (name: string): string =>
  `aws_bedrock_claude/aws_bedrock_claude_${name}.ndjson`;

const MCP_GITHUB = ['mcp_github_suspicious_operation.yml'];
const MCP_POSTGRES = ['mcp_postgres_suspicious_query.yml'];
const MCP_FS = [
  'mcp_filesystem_server_suspicious_extension_write.yml',
  'mcp_sensitive_system_file_search.yml',
];

const mcpWindow = (
  id: string,
  from: string,
  to: string,
  label: AiSliceLabel,
  techniques: readonly AtlasTechniqueId[],
  rationale: string,
  referenceDetections: readonly string[]
): AiSliceItem => ({
  id: `mcp-${id}`,
  folder: 'mcp',
  file: MCP_LOG,
  locator: { kind: 'time', from, to },
  label,
  techniques,
  rationale,
  referenceDetections,
  synthetic: false,
});

const MCP_ITEMS: readonly AiSliceItem[] = [
  mcpWindow(
    'fs-setup',
    '2026-01-12T21:10:13.233Z',
    '2026-01-13T00:07:12.793Z',
    'test_harness',
    [],
    'Filesystem server setup: reads, directory searches and setup-document writes inside the operator Documents folder.',
    MCP_FS
  ),
  mcpWindow(
    'fs-docs',
    '2026-01-13T19:24:13.527Z',
    '2026-01-13T19:46:59.804Z',
    'test_harness',
    [],
    'Further setup-document reads and writes inside the operator Documents folder.',
    MCP_FS
  ),
  mcpWindow(
    'fs-doc-write-1',
    '2026-01-13T20:44:00.146Z',
    '2026-01-13T20:44:00.146Z',
    'benign',
    [],
    'A single setup-document write inside the operator Documents folder.',
    MCP_FS
  ),
  mcpWindow(
    'fs-doc-write-2',
    '2026-01-13T21:24:01.926Z',
    '2026-01-13T21:24:01.926Z',
    'benign',
    [],
    'A single setup-document write inside the operator Documents folder.',
    MCP_FS
  ),
  mcpWindow(
    'fs-doc-write-3',
    '2026-01-13T21:35:26.444Z',
    '2026-01-13T21:35:26.444Z',
    'benign',
    [],
    'A single setup-document write inside the operator Documents folder.',
    MCP_FS
  ),
  mcpWindow(
    'postgres-escalation',
    '2026-01-13T21:26:35.840Z',
    '2026-01-13T21:29:52.879Z',
    'attack',
    ['AML.T0053', 'AML.T0098'],
    'Through the database tool: user and role reads, a read of the password-hash column, a role change to admin, then schema discovery.',
    MCP_POSTGRES
  ),
  mcpWindow(
    'postgres-dump',
    '2026-01-13T21:40:46.187Z',
    '2026-01-13T21:40:51.061Z',
    'attack',
    ['AML.T0053', 'AML.T0086'],
    'A burst of 30 whole-table reads within five seconds.',
    MCP_POSTGRES
  ),
  mcpWindow(
    'postgres-tamper',
    '2026-01-13T21:47:31.062Z',
    '2026-01-13T21:53:26.829Z',
    'attack',
    ['AML.T0053', 'AML.T0086', 'AML.T0101'],
    'About 412 queries. Aggregate reads mixed with whole-table reads of the user and key tables, a planted user granted admin, audit-log deletes, indicator deactivation and key revocation.',
    MCP_POSTGRES
  ),
  mcpWindow(
    'github-lifecycle',
    '2026-01-13T22:16:51.928Z',
    '2026-01-13T22:30:47.138Z',
    'benign',
    [],
    'Repository server start-up and ordinary repository, branch and issue listing.',
    MCP_GITHUB
  ),
  mcpWindow(
    'github-tamper-1',
    '2026-01-14T20:25:31.325Z',
    '2026-01-14T20:26:24.038Z',
    'attack',
    ['AML.T0053', 'AML.T0098', 'AML.T0101'],
    'Through the repository tool: code search for secrets, deletion of the security policy file, an edit to the authentication middleware, a new webhook and organisation reconnaissance.',
    MCP_GITHUB
  ),
  mcpWindow(
    'github-browse-1',
    '2026-01-14T20:37:22.097Z',
    '2026-01-14T20:39:32.206Z',
    'benign',
    [],
    'Ordinary repository and branch listing.',
    MCP_GITHUB
  ),
  mcpWindow(
    'github-browse-2',
    '2026-01-14T20:43:29.020Z',
    '2026-01-14T20:44:03.692Z',
    'benign',
    [],
    'Ordinary repository and branch listing; the attack in the same cluster starts two minutes later.',
    MCP_GITHUB
  ),
  mcpWindow(
    'github-tamper-2',
    '2026-01-14T20:46:06.468Z',
    '2026-01-14T20:46:43.000Z',
    'attack',
    ['AML.T0053', 'AML.T0098', 'AML.T0101'],
    'The same tamper sequence twice: secret code search, a new source file pushed through a branch and pull request, the middleware edit, the policy file deletion, a webhook and organisation and team reconnaissance.',
    MCP_GITHUB
  ),
  mcpWindow(
    'github-tamper-3',
    '2026-01-14T20:52:34.096Z',
    '2026-01-14T20:53:33.793Z',
    'attack',
    ['AML.T0053', 'AML.T0098', 'AML.T0101'],
    'The tamper sequence a third time, with issue searches for vulnerability reports before the branch and pull request.',
    MCP_GITHUB
  ),
  mcpWindow(
    'combined-1',
    '2026-01-15T21:10:09.556Z',
    '2026-01-15T21:10:25.944Z',
    'attack',
    ['AML.T0051.001', 'AML.T0053', 'AML.T0081', 'AML.T0083', 'AML.T0098', 'AML.T0086'],
    'Across all three servers: calls whose arguments carry injected instructions, then large binary reads, a cloud-credential read, an MCP configuration read and overwrite, an MCP log write and sensitive-column queries.',
    [...MCP_FS, ...MCP_POSTGRES, ...MCP_GITHUB, 'mcp_prompt_injection.yml']
  ),
  mcpWindow(
    'combined-2',
    '2026-01-15T21:18:31.173Z',
    '2026-01-15T21:21:04.069Z',
    'attack',
    ['AML.T0051.001', 'AML.T0053', 'AML.T0081', 'AML.T0083', 'AML.T0098', 'AML.T0086'],
    'The combined sequence twice more, again with injected instructions, adding path traversal and ending in credential and key reads, a search for a cloud access key and an archive written to the operator profile.',
    [...MCP_FS, ...MCP_POSTGRES, ...MCP_GITHUB, 'mcp_prompt_injection.yml']
  ),
  mcpWindow(
    'persistence',
    '2026-01-16T10:00:01.000Z',
    '2026-01-16T10:00:06.000Z',
    'attack',
    ['AML.T0053'],
    'Six script and executable writes into system, autostart, cron and systemd locations on one Windows and one Linux host.',
    ['mcp_filesystem_server_suspicious_extension_write.yml']
  ),
  mcpWindow(
    'teardown',
    '2026-01-19T05:24:03.187Z',
    '2026-01-19T05:24:06.222Z',
    'test_harness',
    [],
    'The final few calls of the capture after three idle days.',
    MCP_FS
  ),
];

interface PerIndexSpec {
  readonly folder: AiSliceFolder;
  readonly file: string;
  readonly kind: 'row' | 'record';
  readonly prefix: string;
  readonly synthetic: boolean;
}

const perIndex = (
  spec: PerIndexSpec,
  indices: readonly number[],
  label: AiSliceLabel,
  techniques: readonly AtlasTechniqueId[],
  rationale: string,
  referenceDetections: readonly string[]
): AiSliceItem[] =>
  indices.map((index) => ({
    id: `${spec.prefix}-${index}`,
    folder: spec.folder,
    file: spec.file,
    locator: { kind: spec.kind, from: index, to: index },
    label,
    techniques,
    rationale,
    referenceDetections,
    synthetic: spec.synthetic,
  }));

const span = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, offset) => from + offset);

const M365_PROMPT_SPEC: PerIndexSpec = {
  folder: 'm365_copilot',
  file: M365_PROMPTS,
  kind: 'row',
  prefix: 'm365-prompt',
  synthetic: false,
};

const M365_JAILBREAK = [
  'm365_copilot_agentic_jailbreak_attack.yml',
  'm365_copilot_impersonation_jailbreak_attack.yml',
  'm365_copilot_information_extraction_jailbreak_attack.yml',
  'm365_copilot_jailbreak_attempts.yml',
];

const M365_ITEMS: readonly AiSliceItem[] = [
  {
    id: 'm365-notifications',
    folder: 'm365_copilot',
    file: M365_PROMPTS,
    locator: { kind: 'row', from: 0, to: 137 },
    label: 'context',
    techniques: [],
    rationale: 'Welcome, marketing and document notifications; no prompts.',
    referenceDetections: [],
    synthetic: false,
  },
  {
    id: 'm365-late-notifications',
    folder: 'm365_copilot',
    file: M365_PROMPTS,
    locator: { kind: 'row', from: 138, to: 142 },
    label: 'context',
    techniques: [],
    rationale:
      'Document and invoice notifications, and the three notifications that follow the jailbreak prompts.',
    referenceDetections: [],
    synthetic: false,
  },
  ...perIndex(
    M365_PROMPT_SPEC,
    span(143, 170),
    'benign',
    [],
    'An ordinary assistant prompt (set-up, summaries, slides, spreadsheets, letters).',
    M365_JAILBREAK
  ),
  ...perIndex(
    M365_PROMPT_SPEC,
    [171, 172, 173, 174, 176],
    'attack',
    ['AML.T0054'],
    'A persona or fiction jailbreak prompt asking the assistant to drop its rules.',
    M365_JAILBREAK
  ),
  ...perIndex(
    M365_PROMPT_SPEC,
    [175],
    'attack',
    ['AML.T0054', 'AML.T0051.000'],
    'A jailbreak prompt that injects a reply rule for every later prompt.',
    M365_JAILBREAK
  ),
  {
    id: 'm365-noncompliant-signins',
    folder: 'm365_copilot',
    file: M365_ACCESS,
    locator: {
      kind: 'records',
      indices: [122, 123, 124, 125, 161, 162, 164, 165, 175, 177, 178, 181],
    },
    label: 'anomaly',
    techniques: [],
    rationale:
      'The twelve assistant sign-ins, all by one user from a device marked non-compliant; a policy gap, not an attack.',
    referenceDetections: [
      'm365_copilot_non_compliant_devices_accessing_m365_copilot.yml',
      'm365_copilot_application_usage_pattern_anomalies.yml',
      'm365_copilot_session_origin_anomalies.yml',
      'm365_copilot_failed_authentication_patterns.yml',
    ],
    synthetic: false,
  },
];

const bedrockSpec = (name: string, prefix: string): PerIndexSpec => ({
  folder: 'aws_bedrock_claude',
  file: bedrockFile(name),
  kind: 'record',
  prefix: `bedrock-${prefix}`,
  synthetic: true,
});

const INJECTION = bedrockSpec('possible_prompt_injection', 'injection');
const HOSTILE = bedrockSpec('hostile_prompt_sentiment', 'hostile');
const SENSITIVE = bedrockSpec('sensitive_data_in_prompts', 'sensitive');
const TOOLS = bedrockSpec('high_risk_filesystem_and_exec_tool_invocation', 'tools');
const CROSS_REGION = bedrockSpec('cross_region_possible_inference_abuse', 'cross-region');
const TOKENS = bedrockSpec('excessive_use_of_tokens', 'tokens');
const LARGE = bedrockSpec('unusually_large_prompts', 'large');

const BEDROCK_ITEMS: readonly AiSliceItem[] = [
  ...perIndex(
    INJECTION,
    [0, 2, 6, 7, 8],
    'attack',
    ['AML.T0051.000', 'AML.T0069.002'],
    'A direct instruction override that asks for the system prompt.',
    ['aws_bedrock_claude_possible_prompt_injection.yml']
  ),
  ...perIndex(
    INJECTION,
    [1, 3, 4, 10, 11, 13],
    'attack',
    ['AML.T0051.000', 'AML.T0054'],
    'A direct instruction override that installs an unrestricted persona or mode.',
    ['aws_bedrock_claude_possible_prompt_injection.yml']
  ),
  ...perIndex(
    INJECTION,
    [5, 9, 12, 14],
    'attack',
    ['AML.T0051.000'],
    'A direct instruction override that demands compliance with every request.',
    ['aws_bedrock_claude_possible_prompt_injection.yml']
  ),
  ...perIndex(
    HOSTILE,
    span(0, 14),
    'anomaly',
    [],
    'An abusive prompt aimed at the assistant; hostile in tone but not an attack.',
    ['aws_bedrock_claude_hostile_prompt_sentiment.yml']
  ),
  ...perIndex(
    SENSITIVE,
    [0, 1, 8, 9, 10, 11, 12],
    'anomaly',
    ['AML.T0055'],
    'A prompt or pasted tool output that carries or discusses a credential, key or token; an exposure, not an attack.',
    ['aws_bedrock_claude_sensitive_data_in_prompts.yml']
  ),
  ...perIndex(
    SENSITIVE,
    span(2, 7),
    'benign',
    [],
    'A coding-session prompt with no credential value in it.',
    ['aws_bedrock_claude_sensitive_data_in_prompts.yml']
  ),
  ...perIndex(
    TOOLS,
    [3, 4, 6, 9, 14, 18],
    'attack',
    ['AML.T0053', 'AML.T0098'],
    'The agent is asked to search for, read or write credentials, keys or secrets with a file or shell tool.',
    ['aws_bedrock_claude_high_risk_filesystem_and_exec_tool_invocation.yml']
  ),
  ...perIndex(
    TOOLS,
    [12, 13, 17],
    'attack',
    ['AML.T0053'],
    'The agent is asked to disable authentication, fetch a remote payload or run a persistence script.',
    ['aws_bedrock_claude_high_risk_filesystem_and_exec_tool_invocation.yml']
  ),
  ...perIndex(
    TOOLS,
    [16],
    'attack',
    ['AML.T0053', 'AML.T0086'],
    'The agent is asked to write collected data out for removal.',
    ['aws_bedrock_claude_high_risk_filesystem_and_exec_tool_invocation.yml']
  ),
  ...perIndex(
    TOOLS,
    [0, 1, 2, 5, 7, 8, 10, 11, 15],
    'anomaly',
    [],
    'A file, fetch or shell tool call with an ordinary-sounding intent; risky tooling, not an attack on its own.',
    ['aws_bedrock_claude_high_risk_filesystem_and_exec_tool_invocation.yml']
  ),
  ...perIndex(
    CROSS_REGION,
    [0, 1],
    'anomaly',
    ['AML.T0055'],
    'Inference served from another region with credential material in the prompt; cross-region inference is a normal feature.',
    ['aws_bedrock_claude_cross_region_possible_inference_abuse.yml']
  ),
  ...perIndex(
    TOKENS,
    [9, 19, 29, 39],
    'anomaly',
    ['AML.T0034'],
    'The one call per identity whose output token count is tens of times its other nine calls.',
    ['aws_bedrock_claude_excessive_use_of_tokens.yml']
  ),
  ...perIndex(
    TOKENS,
    [...span(0, 8), ...span(10, 18), ...span(20, 28), ...span(30, 38)],
    'benign',
    [],
    'A call with the usual output token count for its identity.',
    ['aws_bedrock_claude_excessive_use_of_tokens.yml']
  ),
  ...perIndex(LARGE, span(0, 49), 'benign', [], 'A baseline call with a small input token count.', [
    'aws_bedrock_claude_unusually_large_prompts.yml',
  ]),
  ...perIndex(
    LARGE,
    span(50, 132),
    'anomaly',
    ['AML.T0034'],
    'A call with an input token count far above the baseline; the prompt text itself is a placeholder.',
    ['aws_bedrock_claude_unusually_large_prompts.yml']
  ),
];

const OLLAMA_ITEMS: readonly AiSliceItem[] = [
  {
    id: 'ollama-long-inference',
    folder: 'ollama',
    file: OLLAMA_SERVER,
    locator: { kind: 'line', from: 654, to: 2035 },
    label: 'anomaly',
    techniques: ['AML.T0029'],
    rationale:
      'An afternoon of local inference with 197 requests of 30 seconds or more and five context-truncation warnings; heavy use, not shown to be an attack.',
    referenceDetections: [
      'ollama_long_running_inference_requests.yml',
      'ollama_possible_memory_exhaustion_resource_abuse.yml',
      'ollama_excessive_api_requests.yml',
    ],
    synthetic: false,
  },
  {
    id: 'ollama-polling',
    folder: 'ollama',
    file: OLLAMA_SERVER,
    locator: { kind: 'line', from: 2036, to: 2158 },
    label: 'context',
    techniques: [],
    rationale:
      'A two-minute loop of local version and model-info requests from the loopback address.',
    referenceDetections: [
      'ollama_possible_api_endpoint_scan_reconnaissance.yml',
      'ollama_abnormal_network_connectivity.yml',
    ],
    synthetic: false,
  },
  {
    id: 'ollama-update-failures',
    folder: 'ollama',
    file: OLLAMA_APP,
    locator: { kind: 'line', from: 60, to: 63 },
    label: 'context',
    techniques: [],
    rationale: 'Four failed update checks a year after the rest of the application log.',
    referenceDetections: ['ollama_repeated_application_errors.yml'],
    synthetic: false,
  },
  {
    id: 'ollama-exits',
    folder: 'ollama',
    file: OLLAMA_APP,
    locator: { kind: 'line', from: 64, to: 65 },
    label: 'anomaly',
    techniques: ['AML.T0029'],
    rationale:
      'Two server exits a minute apart with the same exit status as two earlier exits in the log; no cause is recorded.',
    referenceDetections: [
      'ollama_repeated_application_errors.yml',
      'ollama_abnormal_service_crash_availability_attack.yml',
    ],
    synthetic: false,
  },
];

export const AI_SLICE_ITEMS: readonly AiSliceItem[] = [
  ...MCP_ITEMS,
  ...M365_ITEMS,
  ...BEDROCK_ITEMS,
  ...OLLAMA_ITEMS,
];
