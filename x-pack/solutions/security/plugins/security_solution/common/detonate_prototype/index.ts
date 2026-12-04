/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/**
 * Detonate prototype — shared contract.
 *
 * Everything in this folder is namespaced `detonate.prototype.*` so it can be
 * removed in one commit, and so nothing here can be mistaken for the shipped
 * detonation service. This module is the single definition of the detonation
 * API that all four analyst surfaces (page, alert action, Agent Builder skill,
 * workflow step) agree on.
 *
 * FIDELITY: field names, enum spellings and worker strings are copied verbatim
 * from the real `/v1/detonate` service — including the misspelled
 * `virtustotal` sample source. A surface that "fixes" a name stops working
 * against the real service, which is the one thing this prototype exists to
 * prove it does. A parity check in the simulator repo diffs these declarations
 * against the service's schema, so drift fails rather than rots.
 */

/** Everything this prototype adds is prefixed with this. */
export const DETONATE_PROTOTYPE_NAMESPACE = 'detonate.prototype' as const;

/** Kibana route prefix for the prototype's proxy to the detonation service. */
export const DETONATE_PROTOTYPE_API = '/internal/detonate_prototype' as const;

export const DETONATE_SUBMIT_FILE_PATH = `${DETONATE_PROTOTYPE_API}/submit_file` as const;
export const DETONATE_SUBMIT_HASH_PATH = `${DETONATE_PROTOTYPE_API}/submit_hash` as const;
export const DETONATE_TASKS_PATH = `${DETONATE_PROTOTYPE_API}/tasks` as const;
export const DETONATE_HEALTHCHECK_PATH = `${DETONATE_PROTOTYPE_API}/healthcheck` as const;
/** Kibana-shaped views of a run, as opposed to the service's raw task. */
export const DETONATE_RUNS_PATH = `${DETONATE_PROTOTYPE_API}/runs` as const;
/** The Detonations dashboard's aggregates over the same filtered runs as the table. */
export const DETONATE_RUNS_STATS_PATH = `${DETONATE_RUNS_PATH}/stats` as const;
/** The Detonations table's server-side groups, over the same filtered runs as the table. */
export const DETONATE_RUNS_GROUPS_PATH = `${DETONATE_RUNS_PATH}/groups` as const;
/** The two plain-text logs the service keeps per run: the startup script's and the sample's own output. */
export const DETONATE_LOG_TYPES = ['script', 'exec'] as const;
export type DetonateLogType = (typeof DETONATE_LOG_TYPES)[number];

/**
 * The most log one read pulls into memory, so a runaway sample cannot make the
 * Kibana route answer an unbounded body. The connector spec caps at the same number.
 */
export const DETONATE_LOG_MAX_CHARS = 200_000;

/** The prototype's app route, registered as a deep link under Security. */
export const DETONATE_PROTOTYPE_APP_PATH = '/detonate_prototype' as const;

/* -------------------------------------------------------------------------- */
/* Worker state machine                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Every worker name the detonation service writes to `last_worker_name`,
 * verbatim: `detonate.server` (the submit itself) and then the queue workers.
 */
export const DETONATE_WORKERS = [
  'detonate.server',
  'detonate.workers.prepare_task_data',
  'detonate.workers.start_vm',
  'detonate.workers.stop_vm',
  'detonate.workers.make_summary',
] as const;

export type DetonateWorkerName = (typeof DETONATE_WORKERS)[number];

/** The four queue workers a run moves through after submit, in order. Progress counts these. */
export const DETONATE_PIPELINE_WORKERS = [
  'detonate.workers.prepare_task_data',
  'detonate.workers.start_vm',
  'detonate.workers.stop_vm',
  'detonate.workers.make_summary',
] as const;

export type DetonatePipelineWorkerName = (typeof DETONATE_PIPELINE_WORKERS)[number];

/**
 * Worker outcomes, verbatim from the service. `retrying` means the worker put
 * the task back on its queue: still in progress, not failed.
 */
export const DETONATE_WORKER_STATUSES = ['started', 'success', 'failure', 'retrying'] as const;
export type DetonateWorkerStatus = (typeof DETONATE_WORKER_STATUSES)[number];

/** The last worker that must succeed for a run to be complete. */
export const DETONATE_TERMINAL_WORKER: DetonateWorkerName = 'detonate.workers.make_summary';

/**
 * The one completion predicate. There is no `status: "done"` field on a task —
 * completion is derived from the worker pair, and any poller that invents an
 * elapsed-time or status-field rule reports completion at the wrong moment, or
 * polls forever on a failed run.
 */
export const isDetonationComplete = (
  task: Pick<DetonateTask, 'last_worker_name' | 'last_worker_status'>
): boolean =>
  task.last_worker_status === 'failure' ||
  (task.last_worker_name === DETONATE_TERMINAL_WORKER && task.last_worker_status === 'success');

/** A run finished, but not the way the analyst wanted. */
export const isDetonationFailed = (task: Pick<DetonateTask, 'last_worker_status'>): boolean =>
  task.last_worker_status === 'failure';

/** Human-readable progress, for a surface that wants to show a stage. */
export const detonationProgress = (
  task: Pick<DetonateTask, 'last_worker_name' | 'last_worker_status'>
): { step: number; of: number; label: string } => {
  // `detonate.server` (just submitted) is step 0: no queue worker has run yet.
  const index = (DETONATE_PIPELINE_WORKERS as readonly string[]).indexOf(task.last_worker_name);
  return {
    step: index < 0 ? 0 : index + 1,
    of: DETONATE_PIPELINE_WORKERS.length,
    label: task.last_worker_name.replace('detonate.workers.', ''),
  };
};

/**
 * What each worker is doing, in words an analyst reads on a step chip. The raw
 * worker name stays available beside it (tooltip, JSON) for anyone debugging
 * the service.
 */
export const DETONATE_WORKER_LABELS: Readonly<Record<DetonateWorkerName, string>> = {
  'detonate.server': 'Submitted',
  'detonate.workers.prepare_task_data': 'Preparing the sample',
  'detonate.workers.start_vm': 'Running in the sandbox',
  'detonate.workers.stop_vm': 'Stopping the sandbox',
  'detonate.workers.make_summary': 'Writing the summary',
};

export interface DetonationStep {
  step: number;
  of: number;
  label: string;
  worker: string;
}

/** The step a run is on, with both its plain label and the raw worker name. */
export const detonationStep = (
  task: Pick<DetonateTask, 'last_worker_name' | 'last_worker_status'>
): DetonationStep => {
  const { step, of } = detonationProgress(task);
  return {
    step,
    of,
    label: DETONATE_WORKER_LABELS[task.last_worker_name] ?? task.last_worker_name,
    worker: task.last_worker_name,
  };
};

/* -------------------------------------------------------------------------- */
/* Enums                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Where a sample came from.
 *
 * FIDELITY: `virtustotal` is misspelled in the real service's enum and is
 * reproduced verbatim. Do not fix it.
 */
export const DETONATE_SAMPLE_SOURCES = ['virtustotal', 'malwarebazaar', 'provided-url'] as const;
export type DetonateSampleSource = (typeof DETONATE_SAMPLE_SOURCES)[number];

/** FIDELITY: the service spells macOS `darwin`. */
export const DETONATE_VM_OS_FAMILIES = ['linux', 'windows', 'darwin'] as const;
export type DetonateVmOsFamily = (typeof DETONATE_VM_OS_FAMILIES)[number];

/** FIDELITY: the service spells it `arm64`, not `aarch64`. Accepted on submit and reported on the task. */
export const DETONATE_VM_ARCHITECTURES = ['arm64', 'x86_64'] as const;
export type DetonateVmArchitecture = (typeof DETONATE_VM_ARCHITECTURES)[number];

/** Where the sandbox VM runs, set by `start_vm`. */
export const DETONATE_VM_PROVIDERS = ['gcp', 'aws', 'azure'] as const;
export type DetonateVmProvider = (typeof DETONATE_VM_PROVIDERS)[number];

/** Extra Fleet integrations the service can add to the sandbox agent policy. */
export const DETONATE_EXTRA_AGENT_INTEGRATIONS = [
  'windows',
  'system',
  'auditd',
  'fim',
  'auditd_manager',
  'network_traffic',
] as const;
export type DetonateExtraAgentIntegration = (typeof DETONATE_EXTRA_AGENT_INTEGRATIONS)[number];

export const DETONATE_DETECTION_SEVERITIES = ['low', 'medium', 'high'] as const;
export type DetonateDetectionSeverity = (typeof DETONATE_DETECTION_SEVERITIES)[number];

/* -------------------------------------------------------------------------- */
/* Alert groups                                                                */
/* -------------------------------------------------------------------------- */

/** Raw alert documents are ES documents; the contract does not narrow them. */
export type DetonateAlertDoc = Record<string, unknown>;

/** The service's per-task alert reads. Each 404s until the sandbox agent enrolls. */
export const DETONATE_ALERT_KINDS = [
  'production-endpoint-alerts',
  'diagnostic-endpoint-alerts',
  'production-detection-alerts',
] as const;
export type DetonateAlertKind = (typeof DETONATE_ALERT_KINDS)[number];

/** The service defaults an alert read to 5000 documents; nothing here needs that many. */
export const DETONATE_MAX_ALERT_DOCS = 1000;

/**
 * Endpoint alerts (production and diagnostic) group by `event.code`.
 * `alert_docs` is null on the task; only the per-task `/groups` reads carry docs.
 */
export interface DetonateEndpointAlertsGroup {
  alerts_count: number;
  alert_docs?: DetonateAlertDoc[] | null;
  event_code: string;
  rule_id?: string | null;
  rule_name?: string | null;
  message?: string | null;
  file_hash_sha256?: string | null;
}

/**
 * Detection alerts group by rule, under their ES field names flattened with
 * underscores — `kibana_alert_rule_name`, not `rule_name`. The two group
 * shapes are genuinely different and must not be merged into one type.
 */
export interface DetonateDetectionAlertsGroup {
  alerts_count: number;
  alert_docs?: DetonateAlertDoc[] | null;
  kibana_alert_rule_name: string;
  kibana_alert_rule_uuid?: string | null;
  kibana_alert_rule_parameters_severity: DetonateDetectionSeverity;
}

/** Indicators extracted from a detonation's own telemetry — DNS questions,
 *  non-private IPs, and file hashes other than the sample's own. */
export interface DetonateExtractedIocs {
  domains: string[];
  ips: string[];
  file_hashes: string[];
}

/* -------------------------------------------------------------------------- */
/* DetonateTask                                                                */
/* -------------------------------------------------------------------------- */

/** A file placed in the VM before detonation. */
export interface DetonateAncillaryFile {
  source_url: string;
  filename: string;
}

/** A file staged for the VM by `prepare_task_data`. */
export interface DetonateTaskFile {
  blob_path: string;
  vm_dest_path: string;
}

/** `{<integration package name>: {<JSONPath>: <new value>}}` */
export type DetonateIntegrationPolicyPatches = Record<string, Record<string, unknown>>;

/**
 * A detonation task, as the service returns it. Optional fields may come back
 * as `null` (the service serializes unset fields); lists are always present.
 */
export interface DetonateTask {
  id: string;
  created_at: string;
  tags: string[];

  sample_hash?: string | null;
  sample_url?: string | null;
  sample_filename?: string | null;
  sample_ext?: string | null;
  sample_source?: DetonateSampleSource | null;

  agent_version: string;
  agent_dist_base_url?: string | null;
  telemetry_cluster_version: string;
  agent_integrations_extra: DetonateExtraAgentIntegration[];
  agent_integration_policies_patches: DetonateIntegrationPolicyPatches;
  agent_defend_integration_policy_artifacts_url: string;

  /**
   * A plain string in the service (room for worker-specific statuses); these
   * unions are every value it writes today.
   */
  last_worker_name: DetonateWorkerName;
  last_worker_status: DetonateWorkerStatus;
  last_worker_status_details?: string | null;

  exec_wait_secs: number;
  pre_exec_commands: string[];
  exec_commands: string[];
  exec_sample_arguments?: string | null;
  otel_parent_trace_obj?: Record<string, string> | null;

  ancillary_files: DetonateAncillaryFile[];
  files: DetonateTaskFile[];

  vm_os_family?: DetonateVmOsFamily | null;
  vm_architecture?: DetonateVmArchitecture | null;
  vm_disk_image?: string | null;
  vm_has_internet: boolean;
  vm_tags: string[];
  vm_globs_to_collect: string[];
  vm_termination_time?: string | null;
  vm_provider?: DetonateVmProvider | null;
  vm_instance_name?: string | null;
  vm_instance_ip?: string | null;
  vm_firewall_rule_name?: string | null;
  vm_zone?: string | null;
  vm_location?: string | null;
  vm_provision_retries: number;
  vm_infra_cleanup_attempted: boolean;

  elastic_agent_id?: string | null;
  elastic_endpoint_id?: string | null;
  /**
   * SECURITY: the service returns the sandbox's Fleet enrollment token in
   * clear. Declared only so `redactDetonateTask` can strip it; nothing in
   * Kibana may read or forward it.
   */
  agent_fleet_enrollment_token?: string | null;

  production_endpoint_alerts_count?: number | null;
  production_endpoint_alert_groups: DetonateEndpointAlertsGroup[];
  diagnostic_endpoint_alerts_count?: number | null;
  diagnostic_endpoint_alert_groups: DetonateEndpointAlertsGroup[];
  production_detection_alerts_count?: number | null;
  production_detection_alert_groups: DetonateDetectionAlertsGroup[];
}

/** The task without fields Kibana must never surface. */
export const redactDetonateTask = (task: DetonateTask): DetonateTask => {
  const { agent_fleet_enrollment_token: _token, ...rest } = task;
  return rest;
};

/** One point on the timeline, from `/tasks/{id}/updates`. */
export interface DetonateTaskUpdate {
  task: DetonateTask;
  timestamp: string;
}

/* -------------------------------------------------------------------------- */
/* Run logs                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * What `/tasks/{id}/script-log` and `/tasks/{id}/exec-log` answer for one run.
 *
 * The service answers 404 both for a task it does not know and for a task whose
 * sandbox has not written the log. The route resolves the task in this space
 * first, which rules out a run the caller may not see but not a run the service
 * has since forgotten, so both meanings can still reach a client and only the
 * second is "not available". That one is a normal state rather than a failure:
 * the UI says "not available" and must not say the run failed.
 */
export type DetonateTaskLog =
  | { available: true; log: string; truncated: boolean }
  | { available: false };

/**
 * The service's `detail` strings for a log that was never written. Matched
 * exactly, in both server clients, so a 404 carrying any other detail (an
 * unknown task, a future meaning) stays an ordinary error instead of being
 * read as "no log".
 */
export const DETONATE_LOG_NOT_WRITTEN_DETAILS: Readonly<Record<DetonateLogType, string>> =
  Object.freeze({
    script: 'No startup script output found for the task',
    exec: 'No detonation output found for the task',
  });

/**
 * The Kibana route for one of a run's logs; `logType` is one of {@link DETONATE_LOG_TYPES}.
 * Browser-side only: the API client builds its request path with it, while the server route
 * declares the same path with `{taskId}` params of its own, so the server must never call this
 * (it would double-encode the id).
 */
export const detonateRunLogPath = (taskId: string, logType: DetonateLogType) =>
  `${DETONATE_TASKS_PATH}/${encodeURIComponent(taskId)}/${logType}-log` as const;

/* -------------------------------------------------------------------------- */
/* Requests and responses                                                      */
/* -------------------------------------------------------------------------- */

/** Longest execution wait the connector accepts; the server's connector client imports it. */
export const DETONATE_MAX_EXEC_WAIT_SECS = 900;

/**
 * The longest a run can still be live: the execution wait cap plus a margin for boot, upload and
 * teardown. A row still saying "running" past this (a run the service lost) is not re-read or polled.
 */
export const DETONATION_RUN_MAX_AGE_MS = (DETONATE_MAX_EXEC_WAIT_SECS + 300) * 1000;

/**
 * A complete run stored without a duration is only repaired while it is this recent: an older one
 * is assumed unrepairable (task gone from the service, no usable updates), and a longer window
 * just repeats failing reads.
 */
export const DETONATION_DURATION_REPAIR_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Execution wait the detonation service applies to a submit that omits `exec_wait_secs`; matches
 * the Detonate simulator's default exec wait (60 s).
 */
export const DETONATE_DEFAULT_EXEC_WAIT_SECS = 60;

/**
 * Fields every submit-* request carries; all optional (the service defaults
 * them). `POST /submit-file`'s multipart `request_json` field is exactly this,
 * beside a `sample_file` file part. `exec_commands` is not here: only the
 * commands and extended submits take it.
 */
export interface DetonateBaseRequest {
  tags?: string[];
  agent_version?: string | null;
  agent_dist_base_url?: string | null;
  agent_defend_integration_policy_artifacts_url?: string;
  agent_integrations_extra?: DetonateExtraAgentIntegration[];
  agent_integration_policies_patches?: DetonateIntegrationPolicyPatches;
  ancillary_files?: DetonateAncillaryFile[];
  exec_wait_secs?: number | null;
  pre_exec_commands?: string[];
  exec_sample_arguments?: string | null;
  sample_filename?: string | null;
  vm_os_family?: DetonateVmOsFamily | null;
  vm_architecture?: DetonateVmArchitecture | null;
  /** One of the service's known images (`/meta` lists them); anything else goes in `custom_vm_disk_image`. */
  vm_disk_image?: string | null;
  custom_vm_disk_image?: string | null;
  vm_has_internet?: boolean;
  vm_globs_to_collect?: string[];
}

/** Where a submit came from. */
export type DetonateSubmitSource = 'alert_flyout' | 'detonate_page' | 'workflow' | 'agent';

/**
 * Where a submit came from, for the results index. Kibana-side only: the routes
 * strip it before the service call, so the service never sees an analyst's
 * alert, host or user.
 */
export interface DetonateSubmitOrigin {
  source?: DetonateSubmitSource;
  alert_ids?: string[];
  host_name?: string;
  user_name?: string;
  file_path?: string;
  workflow_execution_id?: string;
  /** The workflow that ran, so the flyout can link to the execution. */
  workflow_id?: string;
  conversation_id?: string;
}

export interface DetonateHashRequest extends DetonateBaseRequest {
  sample_hash: string;
}

/** `POST /submit-url`. */
export interface DetonateUrlRequest extends DetonateBaseRequest {
  sample_url: string;
}

/** `POST /submit-commands`: needs `vm_os_family` or `vm_disk_image`. */
export interface DetonateCommandsRequest extends DetonateBaseRequest {
  exec_commands: string[];
}

/** `POST /submit-with-files`: this in `request_json`, plus `ancillary_files[]` file parts. */
export interface DetonateExtendedRequest extends DetonateBaseRequest {
  sample_hash?: string | null;
  sample_url?: string | null;
  exec_commands?: string[];
}

/** Both submits answer with the created task. */
export type DetonateSubmitResponse = DetonateTask;

/** A page of tasks. The service reports no total; a short page is the last. */
export interface DetonateTaskSearchResponse {
  tasks: DetonateTask[];
  query_string?: string | null;
  offset: number;
  size: number;
  order: 'asc' | 'desc';
}

/**
 * Deep links for one task (`/tasks/{id}/meta`). The `telemetry_*` links exist
 * once the sandbox agent id is known, `monitoring_*` only with a trace, and
 * `gcp_vpc_logs_url` only with a VM instance name.
 */
export interface DetonateTaskMeta {
  task_url: string;
  task_updates_url: string;
  telemetry_production_endpoint_alerts_url?: string | null;
  telemetry_security_alerts_url?: string | null;
  telemetry_events_url?: string | null;
  monitoring_trace_url?: string | null;
  monitoring_logs_url?: string | null;
  gcp_bucket_folder_url: string;
  gcp_vpc_logs_url?: string | null;
  created_at: string;
}

/* -------------------------------------------------------------------------- */
/* Derived helpers                                                             */
/* -------------------------------------------------------------------------- */

/** Total alerts a run produced, across all three telemetry groups. */
export const totalDetonationAlerts = (task: DetonateTask): number =>
  (task.production_endpoint_alerts_count ?? 0) +
  (task.diagnostic_endpoint_alerts_count ?? 0) +
  (task.production_detection_alerts_count ?? 0);

/**
 * Whether a detonation saw anything at all. A run that completes with zero
 * alerts is a real and meaningful result (no malicious behavior was observed —
 * not proof the sample is safe; possibly a detection gap) — it is not an
 * error, and surfaces must not present it as one.
 */
export const detonationWasBenign = (task: DetonateTask): boolean =>
  isDetonationComplete(task) && !isDetonationFailed(task) && totalDetonationAlerts(task) === 0;

/**
 * Diagnostic-only event codes: behaviors the diagnostic (unblocklisted) side
 * of the run saw that production Defend never fired on. This is the coverage
 * gap the diagnostic telemetry exists to expose — each entry is behavior a
 * blocklist entry suppressed or a rule missed, and the FP-validation tier's
 * exception proposals target exactly this set.
 *
 * Keyed by event_code: the codes are what a rule or exception entry would
 * target, and the same code can fire from several groups (the set, not the
 * multiset).
 */
export const diagnosticOnlyEventCodes = (task: DetonateTask): string[] => {
  const productionCodes = new Set(
    task.production_endpoint_alert_groups.map((group) => group.event_code)
  );
  return [...new Set(task.diagnostic_endpoint_alert_groups.map((group) => group.event_code))]
    .filter((code) => !productionCodes.has(code))
    .sort();
};

/* -------------------------------------------------------------------------- */
/* Learning tier (F7)                                                          */
/* -------------------------------------------------------------------------- */

/**
 * How many consecutive runs — newest first — were benign. The proposal
 * threshold reads this, so the derivation lives here where it is unit-tested,
 * not in the component that renders the button.
 */
export const benignRunStreak = (runs: readonly DetonateTask[]): number => {
  let streak = 0;
  for (const run of runs) {
    if (!detonationWasBenign(run)) break;
    streak += 1;
  }
  return streak;
};

/**
 * The runs a streak counts when one run is being viewed: its completed
 * siblings plus the viewed run itself, newest first. The viewed run is merged
 * in rather than trusted to be in `history`, which can predate its completion.
 */
export const runHistoryIncluding = (
  current: DetonateTask,
  history: readonly DetonateTask[]
): DetonateTask[] => {
  const siblings = history.filter((run) => run.id !== current.id);
  const counted =
    isDetonationComplete(current) && !isDetonationFailed(current)
      ? [current, ...siblings]
      : siblings;
  return counted.sort((a, b) => b.created_at.localeCompare(a.created_at));
};

/** The evidence bar an exception/trusted-app proposal must clear. */
export const PROPOSAL_BENIGN_STREAK_THRESHOLD = 3;

/**
 * The proposal text an analyst pastes into an exception or trusted-app
 * request. Comment-and-link only by design: the proposal carries the evidence,
 * never the write — creating the exception stays an analyst action in the
 * Artifacts UI, where its authz and audit trail live.
 */
export const exceptionProposalComment = (
  hash: string,
  runs: readonly DetonateTask[],
  appPath: string = DETONATE_PROTOTYPE_APP_PATH
): string =>
  [
    `Detonate proposal: ${benignRunStreak(
      runs
    )} consecutive detonation(s) of this sample completed benign (no alerts, no malicious behavior observed in the sandbox).`,
    `Sample: ${hash}`,
    `Runs (newest first): ${runs
      .slice(0, PROPOSAL_BENIGN_STREAK_THRESHOLD)
      .map((run) => `${run.created_at} — ${run.id} (${appPath}/${run.id})`)
      .join('; ')}`,
    'A benign verdict only means no malicious behavior was observed in the sandbox, not that the sample is safe — treat this as evidence toward an exception or trusted-application entry, to be reviewed before anything is enforced.',
  ].join('\n');

/* -------------------------------------------------------------------------- */
/* Verdict                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * What a complete detonation says about the sample. `malicious` (production
 * endpoint alerts or detection rule hits) and `benign` (no alerts) are
 * statements about the sample's behaviour in the sandbox — `benign` means no
 * malicious behaviour was observed, not that the sample is safe.
 * `inconclusive` means a run that completed but raised only diagnostic alerts.
 * A run that failed or has not finished has no verdict at all: see
 * `DetonationRunStatus`.
 */
export const DETONATE_VERDICTS = ['malicious', 'benign', 'inconclusive'] as const;
export type DetonateVerdictName = (typeof DETONATE_VERDICTS)[number];

/** Prefix the prototype uses on the tags it writes to rules and runs (never to production alerts). */
export const DETONATE_TAG_PREFIX = 'detonate:' as const;

/** Prefix of the tag that ties a run back to the alert it was started from
 * (`alert:<alert_id>`). Written by the alert action; read by the verdict
 * derivation and by run-list filters.
 */
export const ALERT_TAG_PREFIX = 'alert:' as const;

/**
 * Tags a validated detection-rule draft carries, on top of its drafted tags:
 * the trial marker, the run it was drafted for, and a per-draft candidate id
 * that later steps use to find the created rule back. Written only by the
 * `validate_draft` guard; read by proposal comments and `_find` filters.
 */
export const DETONATE_TRIAL_TAG = `${DETONATE_TAG_PREFIX}trial` as const;
export const detonateTaskTag = (taskId: string): string => `${DETONATE_TAG_PREFIX}${taskId}`;
export const detonateCandidateTag = (candidateId: string): string =>
  `${DETONATE_TAG_PREFIX}candidate:${candidateId}`;

/** The `alert:<id>` tag for one alert. */
export const alertRunTag = (alertId: string): string => `${ALERT_TAG_PREFIX}${alertId}`;

/** The alert id a run's `alert:<id>` tag points at, when it has one. */
export const parseAlertTag = (tags: string[]): string | undefined => {
  const alertTag = tags.find((tag) => tag.startsWith(ALERT_TAG_PREFIX));
  const alertId = alertTag?.slice(ALERT_TAG_PREFIX.length);
  return alertId ? alertId : undefined;
};

/** Every alert id a run's `alert:<id>` tags point at, deduplicated. */
export const parseAlertTags = (tags: readonly string[]): string[] => [
  ...new Set(
    tags
      .filter((tag) => tag.startsWith(ALERT_TAG_PREFIX))
      .map((tag) => tag.slice(ALERT_TAG_PREFIX.length))
      .filter((alertId) => alertId.length > 0)
  ),
];

/**
 * Prefix of the tag that records the Kibana space a run was submitted from
 * (`space:<space_id>`). The detonation service has no notion of spaces, so
 * Kibana writes this tag on submit and filters on it on every read.
 */
export const SPACE_TAG_PREFIX = 'space:' as const;

/** The `space:<id>` tag for one space. */
export const spaceRunTag = (spaceId: string): string => `${SPACE_TAG_PREFIX}${spaceId}`;

/** Whether a run is visible from `spaceId`. A run without a space tag is visible from none. */
export const runBelongsToSpace = (tags: string[], spaceId: string): boolean =>
  tags.includes(spaceRunTag(spaceId));

/**
 * The sample the demo seeds a guaranteed-benign run for. Its digest matches
 * no recording, so the replay executor resolves it to the negative control —
 * a real run that raised nothing — which makes a benign verdict reproducible
 * on camera. The simulator's contract-parity suite pins this exact value.
 */
export const DETONATE_BENIGN_SEED_SHA256 =
  '9e098f5b65ccb4ecfc0b3a2c790b3f6c3b41fbf561e6bd2d7782d0b8c7f2cf1e' as const;

/** Prefix every detonate-written alert note carries, so it can be found. */
export const DETONATE_NOTE_MARKER = '[detonate] ' as const;

/* -------------------------------------------------------------------------- */
/* Prior-run lookup                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Prior-run lookup route. The service has no reputation endpoint, so "have we
 * seen this sample" is answered from this space's own earlier detonations.
 */
export const DETONATE_PRIOR_RUNS_PATH = `${DETONATE_PROTOTYPE_API}/prior_runs` as const;

/** How many of a hash's newest runs the lookup reads. */
export const DETONATE_PRIOR_RUNS_LOOKBACK = 20;

/** Monthly allowance route: this space's submissions in the current UTC month. */
export const DETONATE_USAGE_PATH = `${DETONATE_PROTOTYPE_API}/usage` as const;

export const DETONATE_DEFAULT_MONTHLY_ALLOWANCE = 500;

/** The service's `GET /tasks` page ceiling. */
export const DETONATE_USAGE_PAGE_SIZE = 200;

/**
 * The count reads at most this many pages. The allowance is capped at the same
 * number of runs, so a count that stops here is already at or over it.
 */
export const DETONATE_USAGE_MAX_PAGES = 50;
export const DETONATE_MAX_MONTHLY_ALLOWANCE = DETONATE_USAGE_PAGE_SIZE * DETONATE_USAGE_MAX_PAGES;

/* -------------------------------------------------------------------------- */
/* Worker handoffs                                                             */
/* -------------------------------------------------------------------------- */

/** Workflows record per-alert decisions here; the internal user writes them. */
export const DETONATE_DECISIONS_PATH = `${DETONATE_PROTOTYPE_API}/decisions` as const;
/** Workflows read which of a batch of alerts a sweep must leave alone. */
export const DETONATE_ALERT_OUTCOMES_PATH = `${DETONATE_PROTOTYPE_API}/alert_outcomes` as const;

/** Where the Hunt and Detection Workers pick up detonated alerts (server `handoffs.ts`). */
export const DETONATE_HANDOFFS_PATH = `${DETONATE_PROTOTYPE_API}/handoffs` as const;

export const detonateRunHandoffPath = (taskId: string) =>
  `${DETONATE_RUNS_PATH}/${encodeURIComponent(taskId)}/handoff` as const;

export const DETONATE_HANDOFF_MARKERS = [
  'detonate:hunt-requested',
  'detonate:hunt-done',
  'detonate:coverage-requested',
  'detonate:coverage-reviewed',
  'detonate:coverage-in-progress',
] as const;
export type DetonateHandoffMarker = (typeof DETONATE_HANDOFF_MARKERS)[number];

export const DETONATE_HANDOFF_KINDS = ['hunt', 'coverage'] as const;
export type DetonateHandoffKind = (typeof DETONATE_HANDOFF_KINDS)[number];

/** Runs returned per list call; a Worker tick handles at most this many. */
export const DETONATE_HANDOFF_MAX_TASKS = 5;

export interface DetonateHandoff {
  task_id: string;
  sha256: string;
  /** This space's alerts whose newest run is this one, oldest first. */
  alert_ids: string[];
}

export interface DetonateHandoffList {
  handoffs: DetonateHandoff[];
}

export interface DetonateHandoffUpdate {
  /** Runs whose markers were rewritten: one, or the call answers 404. */
  updated: number;
}

export interface DetonateDecisionWrite {
  /** Decisions stored. */
  written: number;
}

export interface DetonateAlertOutcomes {
  /** Only the alerts a sweep must leave alone; an absent alert is free to pick. */
  outcomes: Record<string, DetonateAlertOutcome>;
}

/** Workflows read the open-alert hashes no detonation has covered yet. */
export const DETONATE_SWEEP_CANDIDATES_PATH = `${DETONATE_PROTOTYPE_API}/sweep_candidates` as const;

/** Hashes per page of the sweep's scan; the outcomes lookup caps at the same 200. */
export const DETONATE_SWEEP_PAGE_SIZE = 200;

/** The scan reads at most this many pages, so a space with a huge backlog cannot make one sweep unbounded. */
export const DETONATE_SWEEP_MAX_PAGES = 25;

export const DETONATE_SWEEP_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;

export interface DetonateSweepCandidates {
  /** Positional rows `[alert_id, sha256]`, newest hash first; one representative alert per hash. */
  values: Array<[string, string]>;
  /** Unique valid hashes the scan examined, decided or not — deduplicated per hash, not the number of alerts read. */
  scanned: number;
  /** The scan hit its page bound before filling the limit, so more hashes may remain unexamined. */
  truncated: boolean;
}

/* -------------------------------------------------------------------------- */
/* Sandbox telemetry                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Sandbox alerts are copied into one hidden data stream per space, kept apart
 * from production alerts. The `.kibana-` prefix is what lets Kibana's internal
 * user create and write the stream; analysts need an explicit grant on the
 * exact name, because wildcards do not expand to hidden streams.
 */
export const DETONATE_SANDBOX_STREAM_PREFIX = '.kibana-detonate-sandbox-' as const;
export const DETONATE_SANDBOX_TEMPLATE_NAME = 'kibana-detonate-sandbox' as const;
export const DETONATE_SANDBOX_RETENTION = '30d' as const;

/** Kibana space ids are already lowercase `[a-z0-9_-]`; anything else cannot name a stream. */
const SANDBOX_SPACE_ID_PATTERN = /^[a-z0-9_-]{1,128}$/;

export const detonateSandboxStreamName = (spaceId: string): string => {
  if (!SANDBOX_SPACE_ID_PATTERN.test(spaceId)) {
    throw new Error(`Space id "${spaceId}" cannot name a sandbox data stream.`);
  }
  return `${DETONATE_SANDBOX_STREAM_PREFIX}${spaceId}`;
};

/**
 * One plain hidden index per space holding a document per run, upserted by task
 * id. Interim name: it becomes `logs-detonate.results-*` once the service
 * writes its own results.
 */
export const DETONATE_RESULTS_INDEX_PREFIX = '.kibana-detonate-results-' as const;
export const DETONATE_RESULTS_TEMPLATE_NAME = 'kibana-detonate-results' as const;

export const detonateResultsIndexName = (spaceId: string): string => {
  if (!SANDBOX_SPACE_ID_PATTERN.test(spaceId)) {
    throw new Error(`Space id "${spaceId}" cannot name a results index.`);
  }
  return `${DETONATE_RESULTS_INDEX_PREFIX}${spaceId}`;
};

/**
 * The three kinds of document in the results index. A run is keyed by task id; an
 * alert decision is keyed by alert id and records what a sweep decided about
 * that alert, so production alerts are never written to; a hash hold is keyed by
 * sample hash and marks a submission whose outcome is unknown, so the same sample
 * is not submitted again until the hold ages out.
 */
export const DETONATE_DOC_KINDS = ['run', 'alert_decision', 'hash_hold'] as const;
export type DetonateDocKind = (typeof DETONATE_DOC_KINDS)[number];

/** `queued` and `running` are transient; `released` clears a claim and never excludes. */
export const DETONATE_DECISION_STATES = [
  'queued',
  'running',
  'released',
  'verdict_applied',
  'known_malicious',
  'skipped',
  'not_eligible',
] as const;
export type DetonateDecisionState = (typeof DETONATE_DECISION_STATES)[number];

/** Decisions a sweep must not revisit. */
export const DETONATE_TERMINAL_DECISION_STATES = [
  'verdict_applied',
  'known_malicious',
  'skipped',
  'not_eligible',
] as const satisfies readonly DetonateDecisionState[];

/**
 * A `queued` or `running` decision older than this no longer excludes its alert,
 * so a claim whose release step never ran cannot hide the alert forever. A hash
 * hold ages out by the same limit, so a submission whose answer was lost cannot
 * hide a sample forever either.
 */
export const DETONATE_TRANSIENT_DECISION_TTL_MS = 2 * 60 * 60 * 1000;

/** Failed runs after which a sweep stops re-picking the same alert. */
export const DETONATE_MAX_FAILED_RUNS = 3;

/**
 * Why a sweep leaves an alert alone: a terminal or fresh decision, a finished
 * run, the failure cap, or a fresh hold on the sample's hash.
 *
 * `submission_unknown` is not a decision and is never written to an alert: it
 * only reports that the sample's submission may have been accepted, so a second
 * one could start a second sandbox for the same sample.
 */
export type DetonateAlertOutcomeState =
  | DetonateDecisionState
  | 'completed'
  | 'retry_capped'
  | 'submission_unknown';

export interface DetonateAlertOutcome {
  state: DetonateAlertOutcomeState;
  verdict?: DetonateVerdictName;
  task_id?: string;
}

/** Copy a run's sandbox alerts into this space's sandbox stream. */
export const detonateRunIngestPath = (taskId: string) =>
  `${DETONATE_RUNS_PATH}/${encodeURIComponent(taskId)}/ingest` as const;

/** Copy a run's process events into the stream and get the Session View config. */
export const detonateRunSessionPath = (taskId: string) =>
  `${DETONATE_RUNS_PATH}/${encodeURIComponent(taskId)}/session` as const;

/**
 * Everything the Session View tab needs for one run. Null-shaped (no
 * `session_entity_id`) when the run recorded no process events: the tab
 * renders its empty state rather than an error, because a run with no
 * recorded behavior is a fact about the run, not a failure.
 */
export interface DetonateRunSessionResult {
  task_id: string;
  /** The space's sandbox stream — the index Session View queries. */
  index: string;
  /** The run's entry leader: Session View's tree root. Absent when no events. */
  session_entity_id?: string;
  /** Earliest recorded event; lower-bounds Session View's time range. */
  session_start_time?: string;
  /** Process events copied into the stream by this call (idempotent re-copy). */
  ingested: number;
  duplicates: number;
  dropped: number;
  failed: number;
}

export interface DetonateSandboxIngestResult {
  task_id: string;
  stream: string;
  ingested: number;
  /** Already copied by an earlier call; the copy is idempotent. */
  duplicates: number;
  /** No `@timestamp`, so the doc cannot be placed on a timeline. */
  dropped: number;
  failed: number;
  /** Alert kinds whose read failed; their docs are missing from the counts. */
  unread_kinds: DetonateAlertKind[];
}

/** Sandbox-match count for one run, run by the route as the internal user. */
export interface DetonateSandboxCountResult {
  count: number;
}

/* -------------------------------------------------------------------------- */
/* Behavior diff between two runs of the same sample (N2)                      */
/* -------------------------------------------------------------------------- */

/** Copy a run's alerts and events, then answer how its behavior differs from a prior run's. */
export const detonateRunDiffPath = (taskId: string) =>
  `${DETONATE_RUNS_PATH}/${encodeURIComponent(taskId)}/diff` as const;

/** The run as one flat record, as the result flyout's Table and JSON tabs read it. */
export const detonateRunRecordPath = (taskId: string) =>
  `${DETONATE_RUNS_PATH}/${encodeURIComponent(taskId)}/record` as const;

/**
 * ES|QL groups docs without an `event.category` under null; the diff keeps
 * them as an explicit class rather than dropping them, because diagnostic
 * telemetry legitimately carries no category.
 */
export const DETONATE_UNCATEGORIZED = 'uncategorized' as const;

export interface DetonateCategoryCount {
  category: string;
  count: number;
}

/** One run's side of the diff: what was measured, not how it compares. */
export interface DetonateRunDiffSide {
  task_id: string;
  /** Absent when the run failed or has not finished. */
  verdict?: DetonateVerdictName;
  /** Per-category doc counts, sorted by category name. */
  categories: DetonateCategoryCount[];
}

/** One category's comparison, current run against the prior one. */
export interface DetonateCategoryDelta {
  category: string;
  current: number;
  prior: number;
  /** current - prior; a category present on one side only diffs its whole count. */
  delta: number;
}

export interface DetonateRunDiffResult {
  task_id: string;
  /** The run `current` was compared against. */
  against_task_id: string;
  /**
   * False when `against` was caller-chosen but is not an earlier completed
   * run of the same sample in this space; the diff still answers (against an
   * unrelated run is a valid question) but the UI must not present it as
   * "previous run of this sample".
   */
  comparable: boolean;
  current: DetonateRunDiffSide;
  prior: DetonateRunDiffSide;
  /** Union of both sides' categories, largest absolute delta first. */
  delta: DetonateCategoryDelta[];
}

/**
 * A first run of a sample has no earlier run to diff against. The shape says
 * exactly that, so the card renders its empty state instead of a zero-delta
 * table that would read as "behavior unchanged".
 */
export interface DetonateRunDiffEmpty {
  task_id: string;
  reason: 'no-prior-run';
}

/**
 * Union diff of two per-category count maps, sorted most-changed first. Pure:
 * the route computes it once server-side, and the tests pin the ordering and
 * the null-category naming (`uncategorized`) here.
 */
export const diffCategoryCounts = (
  current: Readonly<Record<string, number>>,
  prior: Readonly<Record<string, number>>
): DetonateCategoryDelta[] => {
  const categories = new Set([...Object.keys(current), ...Object.keys(prior)]);
  return [...categories]
    .map((category) => {
      const c = current[category] ?? 0;
      const p = prior[category] ?? 0;
      return { category, current: c, prior: p, delta: c - p };
    })
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.category.localeCompare(b.category));
};

export interface DetonateUsage {
  /** Runs submitted from this space since `since`. Every submission counts. */
  used: number;
  allowance: number;
  /** 00:00 UTC on the 1st of the current month. */
  since: string;
  /** 00:00 UTC on the 1st of the next month. */
  resetsAt: string;
  /** The count stopped at the page cap, so `used` is a lower bound. */
  truncated: boolean;
}

/** The allowance window that contains `now`: this UTC month. */
export const detonateAllowanceWindow = (now: Date): { since: string; resetsAt: string } => {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return {
    since: new Date(Date.UTC(year, month, 1)).toISOString(),
    // Date.UTC rolls month 12 over into January of the next year.
    resetsAt: new Date(Date.UTC(year, month + 1, 1)).toISOString(),
  };
};

export const isAllowanceExhausted = ({
  used,
  allowance,
}: Pick<DetonateUsage, 'used' | 'allowance'>) => used >= allowance;

/**
 * `known-malicious` means the newest completed run of this sample in this
 * space was malicious. `unknown` is honest uncertainty — no run, or no
 * malicious one — and must route the sample to a detonation, never be read as
 * benign.
 */
export const DETONATE_PRIOR_RUN_STATUSES = ['known-malicious', 'unknown'] as const;
export type DetonatePriorRunStatus = (typeof DETONATE_PRIOR_RUN_STATUSES)[number];

export const DETONATE_PRIOR_RUN_SOURCE = 'prior-detonation' as const;

/** The lookup's answer for one digest. */
export interface DetonatePriorRunResponse {
  sha256: string;
  status: DetonatePriorRunStatus;
  source: typeof DETONATE_PRIOR_RUN_SOURCE;
  /** The newest completed run the status was read from, when there is one. */
  last_task_id?: string;
  last_verdict?: DetonateVerdictName;
  last_seen?: string;
}

/** A value quoted for an ES `query_string` phrase. */
export const quoteQueryValue = (value: string): string =>
  `"${value.replace(/[\\"]/g, (char) => `\\${char}`)}"`;

/** The service-side search for one space's runs, optionally narrowed. */
export const spaceTaskQuery = (
  spaceId: string,
  filters: { sampleHash?: string; alertId?: string } = {}
): string =>
  [
    `tags:${quoteQueryValue(spaceRunTag(spaceId))}`,
    ...(filters.sampleHash ? [`sample_hash:${quoteQueryValue(filters.sampleHash)}`] : []),
    ...(filters.alertId ? [`tags:${quoteQueryValue(alertRunTag(filters.alertId))}`] : []),
  ].join(' AND ');

/**
 * Where a run is, independent of what it found. Only a `complete` run has a
 * verdict. There is no `queued` run status: `DetonateTask` requires a last worker
 * and a worker status, so nothing marks "accepted, no worker started". `queued`
 * is only an alert state (a Worker marked the alert for detonation without
 * submitting it).
 */
export const DETONATION_RUN_STATUSES = ['running', 'complete', 'failed'] as const;
export type DetonationRunStatus = (typeof DETONATION_RUN_STATUSES)[number];

/** Run status read off a task. A failed run is terminal but never `complete`. */
export const deriveDetonationRunStatus = (task: DetonateTask): DetonationRunStatus => {
  if (isDetonationFailed(task)) return 'failed';
  return isDetonationComplete(task) ? 'complete' : 'running';
};

interface DetonateConclusionBase {
  task_id: string;
  /** The alert this run was started from, parsed off its `alert:<id>` tag. */
  alert_id?: string;
  total_alerts_count: number;
  endpoint_alert_event_codes: string[];
  detection_rule_names: string[];
  /**
   * The one-line human summary. This is the body of the alert note the apply
   * step writes, so it must stand alone without the surrounding UI.
   */
  evidence: string;
  /** The sandbox OS this verdict's artifacts target, when the task recorded one. */
  vm_os_family?: DetonateVmOsFamily;
}

/**
 * One detonation's conclusion, shaped for workflows and notes. A verdict
 * exists only on a `complete` run; a failed or unfinished run carries evidence
 * describing what happened and nothing else.
 */
export type DetonateVerdict = DetonateConclusionBase &
  (
    | {
        status: 'complete';
        verdict: DetonateVerdictName;
      }
    | {
        status: Exclude<DetonationRunStatus, 'complete'>;
        verdict?: undefined;
      }
  );

/**
 * Derive the verdict from a task. Pure: no IO, no clock, no randomness —
 * the same task always yields the same verdict, which is what makes the
 * derivation unit-testable and the apply step a dumb writer.
 */
export const deriveDetonateVerdict = (task: DetonateTask): DetonateVerdict => {
  const eventCodes = [
    ...new Set(
      [...task.production_endpoint_alert_groups, ...task.diagnostic_endpoint_alert_groups].map(
        (group) => group.event_code
      )
    ),
  ];
  const ruleNames = [
    ...new Set(task.production_detection_alert_groups.map((group) => group.kibana_alert_rule_name)),
  ];
  const total = totalDetonationAlerts(task);
  const hardEvidence =
    (task.production_endpoint_alerts_count ?? 0) + (task.production_detection_alerts_count ?? 0);

  const base: DetonateConclusionBase = {
    task_id: task.id,
    ...(parseAlertTag(task.tags) ? { alert_id: parseAlertTag(task.tags) } : {}),
    // Passed through for consumers that need the sandbox OS — e.g. an
    // endpoint blocklist artifact is compiled per OS and accepts exactly one.
    ...(task.vm_os_family ? { vm_os_family: task.vm_os_family } : {}),
    total_alerts_count: total,
    endpoint_alert_event_codes: eventCodes,
    detection_rule_names: ruleNames,
    evidence: '',
  };

  const status = deriveDetonationRunStatus(task);
  if (status === 'failed') {
    return {
      ...base,
      status,
      evidence: `Detonation failed at ${task.last_worker_name}${
        task.last_worker_status_details
          ? ` (${task.last_worker_status_details})`
          : ' — the sandbox never finished, so this says nothing about the sample.'
      }`,
    };
  }
  if (status !== 'complete') {
    return {
      ...base,
      status,
      evidence: `Detonation has not completed (last: ${task.last_worker_name}/${task.last_worker_status}).`,
    };
  }

  let verdict: DetonateVerdictName;
  let evidence: string;
  if (total === 0) {
    verdict = 'benign';
    evidence =
      'Detonation completed and raised no alerts — no malicious behavior was observed in the ' +
      'sandbox, which is not proof the sample is safe (nothing may have detected it). ' +
      'Suggest reviewing before closing the alert.';
  } else if (hardEvidence === 0) {
    // Diagnostic alerts alone show Defend observed the behavior, not that a
    // customer's Defend or any rule would have flagged it — not enough to
    // close alerts as true positives or blocklist the sample.
    verdict = 'inconclusive';
    const codes = eventCodes.length > 0 ? eventCodes.join(', ') : 'none';
    evidence =
      `Detonation raised ${total} diagnostic alert(s) only: ${codes}. No production endpoint ` +
      'alerts and no detection rule hits, so the behavior is suspicious but unconfirmed — ' +
      'review the diagnostic events before acting on the alert.';
  } else {
    verdict = 'malicious';
    const codes = eventCodes.length > 0 ? eventCodes.join(', ') : 'none';
    const rules = ruleNames.length > 0 ? ruleNames.join(', ') : 'none';
    evidence = `Detonation raised ${total} alert(s): ${codes} (detection rules: ${rules}).`;
  }

  return { ...base, status, verdict, evidence };
};

export const DETONATE_CONFIDENCE_LEVELS = ['high', 'medium', 'low'] as const;
export type DetonateConfidence = (typeof DETONATE_CONFIDENCE_LEVELS)[number];

/**
 * How much weight a verdict carries. `malicious` rests on production alerts or
 * rule hits, so it is high; `benign` is a real observation that proves nothing
 * about what was not detected, so it is medium; `inconclusive` is low.
 */
export const detonationConfidence = (verdict: DetonateVerdictName): DetonateConfidence => {
  switch (verdict) {
    case 'malicious':
      return 'high';
    case 'benign':
      return 'medium';
    default:
      return 'low';
  }
};

/* -------------------------------------------------------------------------- */
/* State                                                                       */
/* -------------------------------------------------------------------------- */

/** States of an alert that has no run to read them from. */
export const DETONATION_ALERT_STATES = [
  'queued',
  'not_analyzed',
  'allowance_reached',
  'unsupported_os',
] as const;
export type DetonationAlertState = (typeof DETONATION_ALERT_STATES)[number];

export const DETONATION_STATES = [...DETONATION_RUN_STATUSES, ...DETONATION_ALERT_STATES] as const;
export type DetonationState = (typeof DETONATION_STATES)[number];

/** ECS `host.os.type` to the service's OS family; `undefined` for one it has no VM for. */
export const detonateOsFamilyFromHostOsType = (
  hostOsType: string
): DetonateVmOsFamily | undefined => {
  switch (hostOsType.toLowerCase()) {
    case 'linux':
      return 'linux';
    case 'windows':
      return 'windows';
    case 'macos':
      return 'darwin';
    default:
      return undefined;
  }
};

/**
 * Read a prior-run status off a hash's runs, newest first. Runs from other
 * spaces are dropped again here even though the query already filtered them:
 * the service's search is not the isolation boundary.
 */
export const derivePriorRunLookup = (
  sha256: string,
  tasks: readonly DetonateTask[],
  spaceId: string
): DetonatePriorRunResponse => {
  const lastCompleted = tasks.find(
    (task) =>
      runBelongsToSpace(task.tags, spaceId) &&
      task.sample_hash?.toLowerCase() === sha256 &&
      deriveDetonationRunStatus(task) === 'complete'
  );
  if (!lastCompleted) {
    return { sha256, status: 'unknown', source: DETONATE_PRIOR_RUN_SOURCE };
  }
  const { verdict } = deriveDetonateVerdict(lastCompleted);
  return {
    sha256,
    status: verdict === 'malicious' ? 'known-malicious' : 'unknown',
    source: DETONATE_PRIOR_RUN_SOURCE,
    last_task_id: lastCompleted.id,
    last_verdict: verdict,
    last_seen: lastCompleted.created_at,
  };
};

/**
 * A run as one flat, ECS-style document, the source for the result flyout's
 * Table and JSON tabs. Every field is listed explicitly and nothing is spread
 * from the task, so a field the service adds later cannot reach a reader.
 */
export interface DetonationRecord {
  '@timestamp': string;
  'detonate.doc_kind': 'run';
  'event.start': string;
  'event.end'?: string;
  /** Nanoseconds, as in ECS. */
  'event.duration'?: number;
  'detonate.task_id': string;
  'detonate.alert_id'?: string;
  'detonate.state': DetonationRunStatus;
  'detonate.verdict'?: DetonateVerdictName;
  'detonate.confidence'?: DetonateConfidence;
  'detonate.evidence'?: string;
  'detonate.step.number': number;
  'detonate.step.of': number;
  'detonate.step.label': string;
  'detonate.step.worker': string;
  'detonate.step.status': string;
  'detonate.step.details'?: string;
  'file.hash.sha256'?: string;
  'file.name'?: string;
  'detonate.sample.source'?: string;
  'detonate.vm.os_family'?: string;
  'detonate.vm.architecture'?: string;
  'detonate.vm.has_internet': boolean;
  'detonate.alerts.total': number;
  'detonate.alerts.production_endpoint': number;
  'detonate.alerts.diagnostic_endpoint': number;
  'detonate.alerts.production_detection': number;
  'detonate.endpoint_event_codes': string[];
  'detonate.detection_rule_names': string[];
  /** Behaviour only the diagnostic side saw: candidate detections for an analyst. */
  'detonate.detections_to_review': string[];
  /** Absent when no alert read succeeded, so "none found" and "not read" stay distinct. */
  'detonate.iocs.domains'?: string[];
  'detonate.iocs.ips'?: string[];
  'detonate.iocs.file_hashes'?: string[];
  /** The space the run belongs to; the results index is per space. */
  'detonate.space_id'?: string;
  'detonate.source'?: DetonateSubmitOrigin['source'];
  'detonate.submitter'?: string;
  /** The `alert:` tag's alert plus any the caller named. */
  'detonate.origin.alert_ids'?: string[];
  'host.name'?: string;
  'user.name'?: string;
  'file.path'?: string;
  'file.size'?: number;
  'file.mime_type'?: string;
  'detonate.workflow.execution_id'?: string;
  'detonate.workflow.id'?: string;
  'detonate.conversation_id'?: string;
  /** The run's tags without its space tags. */
  tags?: string[];
}

export type DetonationRecordFieldType = 'keyword' | 'date' | 'long' | 'boolean';

/**
 * Every run field and its Elasticsearch type. The server builds the index mapping from it and the
 * Detonations table builds its ad-hoc data view from it, so the two cannot drift.
 */
export const DETONATION_RUN_FIELDS: Readonly<
  Record<keyof DetonationRecord, DetonationRecordFieldType>
> = {
  '@timestamp': 'date',
  'detonate.doc_kind': 'keyword',
  'event.start': 'date',
  'event.end': 'date',
  'event.duration': 'long',
  'detonate.task_id': 'keyword',
  'detonate.alert_id': 'keyword',
  'detonate.state': 'keyword',
  'detonate.verdict': 'keyword',
  'detonate.confidence': 'keyword',
  'detonate.evidence': 'keyword',
  'detonate.step.number': 'long',
  'detonate.step.of': 'long',
  'detonate.step.label': 'keyword',
  'detonate.step.worker': 'keyword',
  'detonate.step.status': 'keyword',
  'detonate.step.details': 'keyword',
  'file.hash.sha256': 'keyword',
  'file.name': 'keyword',
  'detonate.sample.source': 'keyword',
  'detonate.vm.os_family': 'keyword',
  'detonate.vm.architecture': 'keyword',
  'detonate.vm.has_internet': 'boolean',
  'detonate.alerts.total': 'long',
  'detonate.alerts.production_endpoint': 'long',
  'detonate.alerts.diagnostic_endpoint': 'long',
  'detonate.alerts.production_detection': 'long',
  'detonate.endpoint_event_codes': 'keyword',
  'detonate.detection_rule_names': 'keyword',
  'detonate.detections_to_review': 'keyword',
  'detonate.iocs.domains': 'keyword',
  'detonate.iocs.ips': 'keyword',
  'detonate.iocs.file_hashes': 'keyword',
  'detonate.space_id': 'keyword',
  'detonate.source': 'keyword',
  'detonate.submitter': 'keyword',
  'detonate.origin.alert_ids': 'keyword',
  'host.name': 'keyword',
  'user.name': 'keyword',
  'file.path': 'keyword',
  'file.size': 'long',
  'file.mime_type': 'keyword',
  'detonate.workflow.execution_id': 'keyword',
  'detonate.workflow.id': 'keyword',
  'detonate.conversation_id': 'keyword',
  tags: 'keyword',
};

/** Single-valued run fields the Detonations table may sort by; the route rejects any other. */
export const DETONATION_RUNS_SORT_FIELDS = [
  '@timestamp',
  'file.name',
  'file.hash.sha256',
  'detonate.verdict',
  'detonate.state',
  'detonate.alerts.total',
  'detonate.vm.os_family',
  'detonate.source',
] as const;
export type DetonationRunsSortField = (typeof DETONATION_RUNS_SORT_FIELDS)[number];
export type DetonationRunsSortDirection = 'asc' | 'desc';

export const DETONATION_RUNS_MAX_KQL_LENGTH = 1024;
export const DETONATION_RUNS_MAX_SEARCH_LENGTH = 128;
export const DETONATION_RUNS_MAX_PAGE_SIZE = 100;
export const DETONATION_RUNS_DEFAULT_PAGE_SIZE = 50;
/** Elasticsearch's default `index.max_result_window`: `from + size` may not pass it. */
export const DETONATION_RUNS_MAX_RESULT_WINDOW = 10_000;

/** What the Detonations table asks of the runs route. */
export interface DetonationRunsQuery {
  kql?: string;
  /** Free text over hash, name, tag and submitter. */
  search?: string;
  sort_field?: DetonationRunsSortField;
  sort_direction?: DetonationRunsSortDirection;
  /** Paging offset; the time range is `start`/`end`, as `from` is taken. */
  from?: number;
  size?: number;
  /** An ISO date or date math (`now-30d`); with `end`, filters `@timestamp`. */
  start?: string;
  end?: string;
}

export interface DetonationRunsResponse {
  hits: DetonationRecord[];
  total: number;
}

/** Bounds on a time-range string (an ISO date or date math such as `now-30d`). */
export const DETONATION_STATS_MAX_TIME_LENGTH = 64;
/** The trend never has more buckets than this: a longer range gets a coarser interval. */
export const DETONATION_STATS_MAX_TREND_BUCKETS = 120;
/** How many detection rules / endpoint event codes the breakdown lists. */
export const DETONATION_STATS_TOP_TERMS_SIZE = 10;
/** The bucket for a run with no verdict yet (pending, running or failed). */
export const DETONATION_STATS_UNKNOWN_VERDICT = 'unknown' as const;

export type DetonationStatsVerdict = DetonateVerdictName | typeof DETONATION_STATS_UNKNOWN_VERDICT;
export type DetonationStatsVerdictCounts = Record<DetonationStatsVerdict, number>;

/** Run fields the Detonations table may group by; the route rejects any other. */
export const DETONATION_RUNS_GROUP_FIELDS = [
  'detonate.task_id',
  'detonate.verdict',
  'file.hash.sha256',
  'detonate.source',
  'host.name',
  'user.name',
  'detonate.detection_rule_names',
] as const;
export type DetonationRunsGroupField = (typeof DETONATION_RUNS_GROUP_FIELDS)[number];

/** The group-by whose run field holds several values per run; each value is its own group. */
export const DETONATION_RUNS_MULTI_VALUE_GROUP_FIELDS: readonly DetonationRunsGroupField[] = [
  'detonate.detection_rule_names',
];

/** The grouping the table opens with: one group per run. */
export const DETONATION_RUNS_DEFAULT_GROUP_FIELD: DetonationRunsGroupField = 'detonate.task_id';

/** Group levels the table can nest; every level above the last arrives as a parent filter. */
export const DETONATION_GROUPS_MAX_LEVELS = 3;
export const DETONATION_GROUPS_MAX_PARENT_FILTERS = DETONATION_GROUPS_MAX_LEVELS - 1;
export const DETONATION_GROUPS_MAX_VALUE_LENGTH = 512;
/** The serialized parent filters: count and value length bound it, this keeps the query string sane. */
export const DETONATION_GROUPS_MAX_PARENTS_LENGTH = 2048;
export const DETONATION_GROUPS_MAX_PAGE_SIZE = 100;
export const DETONATION_GROUPS_DEFAULT_PAGE_SIZE = 10;
export const DETONATION_GROUPS_MAX_PAGE = 1000;

/** A level above the one being asked for: the run field and the value the analyst opened (null = no value). */
export interface DetonationRunsGroupParent {
  field: DetonationRunsGroupField;
  value: string | null;
}

/** What the Detonations table asks of the groups route: the table's filters plus the grouping. */
export interface DetonationRunGroupsQuery {
  group_by: DetonationRunsGroupField;
  /** A JSON array of {@link DetonationRunsGroupParent}, outermost level first. */
  parents?: string;
  kql?: string;
  search?: string;
  /** Zero-based page of groups. */
  page?: number;
  size?: number;
  start?: string;
  end?: string;
}

export interface DetonationRunGroup {
  /** The group value; null for runs that have none. */
  key: string | null;
  runCount: number;
  verdicts: DetonationStatsVerdictCounts;
  /** Run counts per state; used to say why a group of no-verdict runs has none. */
  states: Record<DetonationRunStatus, number>;
  /** A sample of the group's runs; meaningful when the group is one run. */
  fileName: string | null;
  sha256: string | null;
  alertsTotal: number;
}

export interface DetonationRunGroupsResponse {
  groups: DetonationRunGroup[];
  /** Groups across all pages. */
  groupsCount: number;
  /** Runs across all pages. */
  runsCount: number;
}

/** What the Detonations dashboard asks of the stats route: a time range plus the table's filters. */
export interface DetonationRunStatsQuery {
  /** An ISO date or date math (`now-30d`); filters `@timestamp`. */
  start: string;
  end: string;
  kql?: string;
  search?: string;
}

export interface DetonationStatsTerm {
  key: string;
  count: number;
}

export interface DetonationStatsTrendBucket {
  /** Start of the bucket, epoch milliseconds (UTC). */
  key: number;
  total: number;
  verdicts: DetonationStatsVerdictCounts;
}

export interface DetonationRunStatsResponse {
  /** Runs in the range that match the filters. */
  total: number;
  verdicts: DetonationStatsVerdictCounts;
  /** Mean `event.duration` over runs that have one, in milliseconds; null when none do. */
  meanDurationMs: number | null;
  /** Sums over the runs in range; the diagnostic-only side is deliberately left out. */
  alerts: { siem: number; endpoint: number };
  trend: { intervalMs: number; buckets: DetonationStatsTrendBucket[] };
  topRules: DetonationStatsTerm[];
  topEventCodes: DetonationStatsTerm[];
}
