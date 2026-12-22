/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import YAML from 'yaml';
import { ExecutionStatus } from '@kbn/workflows';
import type { EsWorkflowExecution } from '@kbn/workflows';
import { getManagedWorkflowDefinition } from '@kbn/workflows/managed';
import { createServerStepDefinition } from '@kbn/workflows-extensions/server';
import type { z } from '@kbn/zod/v4';
import { WorkflowRunFixture } from '@kbn/workflows-execution-engine/test_helpers';
import { resumeWorkflow } from '@kbn/workflows-execution-engine/server/execution_functions';
import {
  triageHeadroomStepCommonDefinition,
  triageMatchFpDecisionsStepCommonDefinition,
  triagePlanSweepStepCommonDefinition,
} from '../../common/step_types/alert_triage';
import { reportWorkerOutcomeStepCommonDefinition } from '../../common/step_types/report_worker_outcome_step';
import { withFakeAuthorizationHeader } from './kibana_request_fake';
import { installKibanaRequestTable } from './kibana_request_table';
import type { KibanaRouteKey, RecordedKibanaCall } from './kibana_request_table';
import { CHAIN_SPACE_ID } from './workflow_chain_runner';
import {
  driveChain,
  managedWorkflowDocumentSource,
  requestedWorkflowId,
} from './chain_plumbing_helpers';

export const JOURNEY_SPACE_ID = CHAIN_SPACE_ID;
/** The id the parent runs under, so a child's `parentWorkflowExecutionId` can be asserted. */
export const JOURNEY_PARENT_EXECUTION_ID = 'journey-parent-execution';
/** The identity a scheduled Worker runs as; the sweeps' children use `run-as-mode: inherit`. */
export const JOURNEY_WORKER_IDENTITY = {
  type: 'service_account' as const,
  id: 'alertzero_alert_triage',
  inheritedFrom: { workloadId: 'system-security-floor-alert-triage' },
};

/**
 * The managed workflow ids the journey tests drive. Every id here must be a
 * definition that ships; the fake workflow repository resolves each
 * `workflow.execute`/`workflow.executeAsync` target to that definition.
 */
export const JOURNEY_WORKFLOW_IDS = {
  floorAlertTriage: 'system-security-floor-alert-triage',
  floorAlertTriageBatch: 'system-security-floor-alert-triage-batch',
  floorAlertAnalysis: 'system-security-floor-alert-analysis',
  tuningSweep: 'system-security-rule-tuning-worker',
  tuningReview: 'system-security-rule-tuning-review',
  coverageSweep: 'system-security-coverage-worker',
  coverageReview: 'system-security-coverage-review',
  abortStaleProposals: 'system-security-rule-abort-stale-proposals',
  huntSweep: 'system-security-hunt-continuous-threat-hunt',
  huntFindOrCreateInvestigation: 'system-security-hunt-find-or-create-investigation',
  huntExecute: 'system-security-hunt-execute',
  huntPackageReport: 'system-security-hunt-package-report',
  journalNote: 'system-alertzero-journal-note',
} as const;

const JOURNEY_WORKFLOW_ID_LIST: string[] = Object.values(JOURNEY_WORKFLOW_IDS);

/**
 * The rendered YAML of a shipped managed workflow. The Alert Triage sweep is a
 * template (schedule, autonomy and settings are rendered per Worker), so it is
 * rendered here with the Worker's defaults; every other definition ships as a
 * plain YAML string.
 */
export const journeyWorkflowYaml = (workflowId: string): string => {
  const definition = getManagedWorkflowDefinition(workflowId);
  if (!definition) {
    throw new Error(`Managed definition ${workflowId} does not exist`);
  }
  const isHuntSweep = workflowId === JOURNEY_WORKFLOW_IDS.huntSweep;
  if ('yamlTemplate' in definition && typeof definition.yamlTemplate === 'function') {
    // Hunt Watch locks its autonomy at manual (its template lowers anything else).
    return definition.yamlTemplate({
      settingsVersion: 1,
      autonomyLevel: isHuntSweep ? 'manual' : 'supervised',
      scheduleInterval: isHuntSweep ? '4h' : '15m',
      extras: isHuntSweep
        ? {}
        : {
            autoCloseConfidenceScoreMinThreshold: 0.85,
            budgetPerHour: 1300,
            lookbackHours: 24,
            minSeverity: 'low',
            excludeBuildingBlocks: false,
            excludedRuleTags: [],
          },
    } as never);
  }
  if (!('yaml' in definition) || typeof definition.yaml !== 'string') {
    throw new Error(`Managed definition ${workflowId} has no yaml`);
  }
  return definition.yaml;
};

/** The YAML of a journey workflow, parsed the way the engine stores it. */
const journeyWorkflowDocumentSource = (workflowId: string) => ({
  ...managedWorkflowDocumentSource(workflowId, journeyWorkflowYaml),
  yaml: journeyWorkflowYaml(workflowId),
});

export interface ChildExecution {
  id: string;
  workflowId: string;
  status: ExecutionStatus;
  inputs: Record<string, unknown>;
  parentWorkflowId: string | undefined;
  parentWorkflowExecutionId: string | undefined;
  parentStepId: string | undefined;
  parentWorkflowInvocation: string | undefined;
}

export interface JourneyFixture {
  engine: WorkflowRunFixture;
  kibanaCalls: () => Array<RecordedKibanaCall>;
  setRoute: (key: KibanaRouteKey, response: { status?: number; body: unknown }) => void;
  /** Headroom the sweep's `read_headroom` step reports. */
  setHeadroom: (status: 'ok' | 'behind' | 'unknown') => void;
  /** Batches the sweep's `plan_sweep` step claims. Empty = nothing pending. */
  setPlannedBatches: (
    batches: Array<{ rule_id: string; rule_name: string; alert_ids: string[] }>
  ) => void;
  /** Queues an ES response for the NEXT `elasticsearch.*` step hitting exactly
   * `path` (e.g. `/_query`, `/ai-index-idx-security-investigations/_search`), the
   * query string ignored. Responses are consumed in order; an `Error` makes that
   * step fail. */
  setEsResponse: (path: string, body: unknown) => void;
  esCalls: () => Array<{ path: string; body: unknown }>;
  /**
   * The `workflow.output` a child settled by `run({ driveChildren: true })`
   * completes with, per child workflow id. A sync child with no canned output
   * stays PENDING and its parent parks on it.
   */
  setChildOutput: (workflowId: string, output: Record<string, unknown>) => void;
  /** Runs a top-level journey workflow to its first park or completion. Async
   * children are inserted as PENDING rows and never run. With `driveChildren`,
   * a sync child that has a canned output is settled COMPLETED and the parent
   * is resumed until the sweep stops moving. */
  run: (
    workflowId: string,
    inputs?: Record<string, unknown>,
    options?: { driveChildren?: boolean }
  ) => Promise<void>;
  execution: (executionId: string) => EsWorkflowExecution | undefined;
  /** The top-level execution of the last `run`. */
  parentExecution: () => EsWorkflowExecution | undefined;
  /** The `workflow.output` the top-level run last emitted. */
  output: () => Record<string, any> | undefined;
  /** Every execution row the run's `workflow.executeAsync` steps created, in start order. */
  children: () => ChildExecution[];
  child: (workflowId: string) => ChildExecution;
  stepOutput: (stepId: string) => Record<string, any> | undefined;
}

const NO_HEADROOM: Headroom = { status: 'ok', in_flight: 0, slots: 10 };
/**
 * What `alertzero.triage.matchFpDecisions` reports when the Decisions are off
 * (the only mode): every counter at zero, as the real handler returns. Typed
 * off the schema, so a counter added there fails typecheck here.
 */
const MATCH_FP_DECISIONS_OFF: z.infer<
  typeof triageMatchFpDecisionsStepCommonDefinition.outputSchema
> = {
  status: 'off',
  candidates: 0,
  decisions_matched: 0,
  would_close: 0,
  would_skip: 0,
  closed: 0,
  skipped: 0,
  capped: 0,
  close_failures: 0,
  notes_missing: 0,
  unsettled_decisions: 0,
  blocked_by_verdict: 0,
  left_for_notes: 0,
  deferred: 0,
  out_of_time: false,
  excluded_by_severity: 0,
  held_in_shadow: 0,
  tag_failures: 0,
};
type Headroom = z.infer<typeof triageHeadroomStepCommonDefinition.outputSchema>;
type SweepSkipReason = z.infer<
  typeof triagePlanSweepStepCommonDefinition.outputSchema
>['skip_reason'];
const PLANNED_BATCH = {
  rule_id: 'rule-1',
  rule_name: 'Rule one',
  alert_ids: ['alert-1', 'alert-2'],
};

export const createJourneyFixture = (): JourneyFixture => {
  const engine = new WorkflowRunFixture();
  Object.assign(engine.fakeKibanaRequest, withFakeAuthorizationHeader(engine.fakeKibanaRequest));

  // The two planner steps whose real handlers read Task Manager and the alerts
  // index: stubbed with the REAL schema so a rendered `with:` that stops
  // validating fails loudly. `matchFpDecisions` reports what the flag's default
  // (`off`) produces: nothing checked, nothing tagged.
  let plannedBatches: Array<{ rule_id: string; rule_name: string; alert_ids: string[] }> = [];
  const esResponses = new Map<string, unknown[]>();
  const esCalls: Array<{ path: string; body: unknown }> = [];

  let headroom: Headroom = NO_HEADROOM;
  const headroomStep = createServerStepDefinition({
    ...triageHeadroomStepCommonDefinition,
    handler: async () => ({ output: headroom }),
  });
  const planSweepStep = createServerStepDefinition({
    ...triagePlanSweepStepCommonDefinition,
    handler: async ({ input }) => {
      // Mirrors `plan_sweep.ts`: the planner reads the headroom the sweep hands
      // it and plans nothing unless it is `ok`.
      const headroomStatus = input.headroom.status;
      const skipReason: Record<string, SweepSkipReason | undefined> = {
        behind: 'tm_behind',
        unknown: 'tm_unknown',
        ok: plannedBatches.length > 0 ? 'none' : 'nothing_pending',
      };
      const skipReasonValue: SweepSkipReason | undefined =
        skipReason[headroomStatus] ?? skipReason.ok;
      if (skipReasonValue === undefined) {
        throw new Error(`planSweep stub: unexpected headroom status ${headroomStatus}`);
      }
      const batches = skipReasonValue === 'none' ? plannedBatches : [];
      const alertCount = batches.reduce((sum, batch) => sum + batch.alert_ids.length, 0);
      return {
        output: {
          skip_reason: skipReasonValue,
          batches,
          numbers: {
            pending_alerts: alertCount,
            aged_out_alerts: 0,
            claimed_alerts: alertCount,
            reclaimed_alerts: 0,
            live_batches: 0,
            planned_batches: batches.length,
            planned_alerts: alertCount,
            sweep_budget: 100,
            planned_cost: batches.length,
          },
        },
      };
    },
  });
  const matchFpDecisionsStep = createServerStepDefinition({
    ...triageMatchFpDecisionsStepCommonDefinition,
    handler: async () => ({ output: MATCH_FP_DECISIONS_OFF }),
  });
  // `alertzero.reportWorkerOutcome`: real schema; the handler ships no telemetry.
  const reportWorkerOutcomeStep = createServerStepDefinition({
    ...reportWorkerOutcomeStepCommonDefinition,
    handler: async () => ({ output: { reported: true } }),
  });

  const byId = new Map<string, unknown>([
    [headroomStep.id, headroomStep],
    [planSweepStep.id, planSweepStep],
    [matchFpDecisionsStep.id, matchFpDecisionsStep],
    [reportWorkerOutcomeStep.id, reportWorkerOutcomeStep],
  ]);
  engine.dependencies.workflowsExtensions.hasStepDefinition = jest.fn((stepType: string) =>
    byId.has(stepType)
  ) as never;
  engine.dependencies.workflowsExtensions.getStepDefinition = jest.fn((stepType: string) =>
    byId.get(stepType)
  ) as never;

  // Workflow lookups (`WorkflowRepository.getWorkflow`) and the ES steps both go
  // through the engine's mocked Elasticsearch client.
  const fakeEsRequest = jest.fn(
    async (requestOptions: { path?: string; body?: Record<string, any>; method?: string }) => {
      const body = requestOptions?.body ?? {};
      const path = String(requestOptions?.path ?? '').split('?')[0];
      const okShards = {
        timed_out: false,
        _shards: { total: 1, successful: 1, skipped: 0, failed: 0 },
      };

      // A lookup of an id that does not ship reads as "not found", as the
      // repository does on a cluster without that document.
      const workflowId = requestedWorkflowId(body?.query);
      if (workflowId && JOURNEY_WORKFLOW_ID_LIST.includes(workflowId)) {
        return {
          ...okShards,
          hits: {
            hits: [{ _id: workflowId, _source: journeyWorkflowDocumentSource(workflowId) }],
            total: { value: 1 },
          },
        };
      }
      // Any other workflow lookup (an id that does not ship, or the space
      // copy of a managed id) reads as "not found", as the repository does on
      // a cluster without that document.
      if (workflowId) {
        return { ...okShards, hits: { hits: [], total: { value: 0 } } };
      }

      esCalls.push({ path, body });
      const canned = esResponses.get(path);
      if (canned && canned.length > 0) {
        const next = canned.shift();
        if (next instanceof Error) {
          throw next;
        }
        return next;
      }
      // A search of an index with no canned response reads as a missing index,
      // which is what an index nothing has written yet looks like.
      if (path.endsWith('/_search')) {
        throw Object.assign(new Error('index_not_found_exception: no such index'), {
          meta: { body: { error: { type: 'index_not_found_exception' } } },
        });
      }
      throw new Error(`journey fixture: no canned Elasticsearch response for ${path}`);
    }
  );
  (
    engine.dependencies.coreStart.elasticsearch.client.asInternalUser.search as jest.Mock
  ).mockImplementation(async (params: Record<string, any>) =>
    fakeEsRequest({ body: params, path: '' })
  );
  (engine.dependencies.coreStart.elasticsearch.client.asScoped as jest.Mock).mockReturnValue({
    asCurrentUser: { transport: { request: fakeEsRequest } },
    asInternalUser: engine.dependencies.coreStart.elasticsearch.client.asInternalUser,
  });
  // `elasticsearch.esql.query` calls `asInternalUser.esql.query`, which the core
  // mock answers with a bare default: routed through the same canned table at
  // `/_query`, so a test can queue `values` rows per query in order.
  (
    engine.dependencies.coreStart.elasticsearch.client.asInternalUser.esql.query as jest.Mock
  ).mockImplementation(async (params: Record<string, any>) =>
    fakeEsRequest({ body: params, path: '/_query' })
  );

  const table = installKibanaRequestTable({
    coreStart: engine.dependencies.coreStart,
    fakeRequest: engine.fakeKibanaRequest,
    routes: {},
  });

  // The child seam: `workflow.executeAsync` and `workflow.execute` both call
  // `executeWorkflow` and read the new execution back. This inserts the
  // child's row into the SAME repository, with the parent link and inputs the
  // real engine would write. No child's steps are ever run.
  let childSequence = 0;
  let childOutputs: Record<string, Record<string, unknown>> = {};
  const childToParent = new Map<string, string>();
  (engine.workflowsExecutionEngineMock.executeWorkflow as jest.Mock).mockImplementation(
    async (workflow: { id: string; yaml: string }, context: Record<string, unknown>) => {
      childSequence += 1;
      const childExecutionId = `${workflow.id}-child-${childSequence}`;
      const parent =
        typeof context.parentWorkflowExecutionId === 'string'
          ? engine.workflowExecutionRepositoryMock.workflowExecutions.get(
              context.parentWorkflowExecutionId
            )
          : undefined;
      if (typeof context.parentWorkflowExecutionId === 'string') {
        childToParent.set(childExecutionId, context.parentWorkflowExecutionId);
      }
      // A sync (`workflow.execute`) child parks its parent in WAITING_FOR_CHILD.
      // Nothing in this harness schedules the parent's wake, so the child is
      // settled here with the test's canned output and `driveChain` resumes the
      // parent; a child with no canned output stays PENDING and the parent parks.
      const output = childOutputs[workflow.id];
      engine.workflowExecutionRepositoryMock.workflowExecutions.set(childExecutionId, {
        id: childExecutionId,
        spaceId: context.spaceId,
        workflowId: workflow.id,
        isTestRun: false,
        managed: true,
        workflowDefinition: YAML.parseDocument(workflow.yaml).toJSON(),
        ...(context.inheritParentIdentity === true && parent?.effectiveIdentity
          ? { effectiveIdentity: parent.effectiveIdentity }
          : {}),
        context: {
          inputs: context.inputs,
          parentWorkflowId: context.parentWorkflowId,
          parentWorkflowExecutionId: context.parentWorkflowExecutionId,
          parentStepId: context.parentStepId,
          parentWorkflowInvocation: context.parentWorkflowInvocation,
          ...(output ? { output } : {}),
        },
        status: output ? ExecutionStatus.COMPLETED : ExecutionStatus.PENDING,
        createdAt: new Date().toISOString(),
        createdBy: 'system',
        triggeredBy: 'workflow-step',
      } as any);
      return { workflowExecutionId: childExecutionId };
    }
  );

  const resumeParent = () =>
    resumeWorkflow({
      workflowRunId: JOURNEY_PARENT_EXECUTION_ID,
      spaceId: CHAIN_SPACE_ID,
      signal: engine.taskAbortController.signal,
      logger: engine.loggerMock,
      config: engine.configMock,
      fakeRequest: engine.fakeKibanaRequest,
      dependencies: engine.dependencies,
      workflowsExecutionEngine: engine.workflowsExecutionEngineMock,
      internalResumeWorkflowExecution: engine.internalResumeWorkflowExecutionMock,
      workflowExecutionRepository: engine.workflowExecutionRepositoryMock as never,
      stepExecutionRepository: engine.stepExecutionRepositoryMock as never,
    });

  const parentSteps = () =>
    [...engine.stepExecutionRepositoryMock.stepExecutions.values()]
      .filter((step) => step.workflowRunId === JOURNEY_PARENT_EXECUTION_ID)
      .sort((a, b) => a.globalExecutionIndex - b.globalExecutionIndex);

  const childRows = (): ChildExecution[] =>
    [...engine.workflowExecutionRepositoryMock.workflowExecutions.values()]
      .filter((execution) => execution.id !== JOURNEY_PARENT_EXECUTION_ID)
      .map((execution) => {
        const context = (execution.context ?? {}) as Record<string, any>;
        return {
          id: execution.id,
          workflowId: execution.workflowId,
          status: execution.status,
          inputs: (context.inputs ?? {}) as Record<string, unknown>,
          parentWorkflowId: context.parentWorkflowId,
          parentWorkflowExecutionId: context.parentWorkflowExecutionId,
          parentStepId: context.parentStepId,
          parentWorkflowInvocation: context.parentWorkflowInvocation,
        };
      });

  return {
    engine,
    kibanaCalls: table.calls,
    setRoute: table.setRoute,
    setHeadroom: (status) => {
      headroom =
        status === 'ok'
          ? NO_HEADROOM
          : status === 'behind'
            ? { status, lag_ms: 180_000 }
            : { status };
    },
    setPlannedBatches: (batches) => {
      plannedBatches = batches;
    },
    setEsResponse: (path, body) => {
      esResponses.set(path, [...(esResponses.get(path) ?? []), body]);
    },
    setChildOutput: (workflowId, output) => {
      childOutputs = { ...childOutputs, [workflowId]: output };
    },
    esCalls: () => esCalls.map((call) => ({ ...call })),
    run: async (workflowId, inputs = {}, { driveChildren = false } = {}) => {
      await engine.runWorkflow({
        workflowYaml: journeyWorkflowYaml(workflowId),
        workflowId,
        executionId: JOURNEY_PARENT_EXECUTION_ID,
        effectiveIdentity: JOURNEY_WORKER_IDENTITY,
        inputs,
      });
      // A step that retries or waits parks the run; re-tick it to a terminal
      // status the way Task Manager would.
      await engine.driveToTerminal();
      if (driveChildren) {
        // Every child is settled on start, so there is nothing to run: only
        // the parked parent is resumed. A child left PENDING on purpose (no
        // canned output) keeps the parent parked and the loop gives up.
        try {
          await driveChain({
            repository: engine.workflowExecutionRepositoryMock,
            run: async () => {},
            resume: async () => {
              await resumeParent();
            },
            childToParent,
            maxTicks: 20,
          });
        } catch (error) {
          // Usually a child left PENDING with no canned output, but driveChain
          // also throws on maxTicks and a failed resume: keep the original.
          throw new Error(
            `journey fixture: the sweep did not settle (a child with no canned output from setChildOutput keeps it parked): ${
              error instanceof Error ? error.message : String(error)
            }`,
            { cause: error }
          );
        }
      }
    },
    execution: (executionId) =>
      engine.workflowExecutionRepositoryMock.workflowExecutions.get(executionId),
    parentExecution: () =>
      engine.workflowExecutionRepositoryMock.workflowExecutions.get(JOURNEY_PARENT_EXECUTION_ID),
    output: () => {
      const emit = parentSteps().filter(
        (step) => step.stepType === 'workflow.output' && step.status === ExecutionStatus.COMPLETED
      );
      return emit[emit.length - 1]?.output as Record<string, any> | undefined;
    },
    children: childRows,
    child: (workflowId) => {
      const rows = childRows().filter((row) => row.workflowId === workflowId);
      if (rows.length !== 1) {
        throw new Error(`Expected exactly one ${workflowId} child, found ${rows.length}`);
      }
      return rows[0];
    },
    stepOutput: (stepId) => {
      const steps = parentSteps().filter((step) => step.stepId === stepId);
      return steps[steps.length - 1]?.output as Record<string, any> | undefined;
    },
  };
};

export const PLANNED_BATCH_RULE = PLANNED_BATCH;
