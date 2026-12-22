/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { ExecutionStatus } from '@kbn/workflows';
import {
  createJourneyFixture,
  JOURNEY_PARENT_EXECUTION_ID,
  JOURNEY_SPACE_ID,
  JOURNEY_WORKFLOW_IDS,
  JOURNEY_WORKER_IDENTITY,
} from './journey_chain_fixture';
import type { JourneyFixture } from './journey_chain_fixture';

/**
 * J3, L1: the Continuous Threat Hunt sweep's first two `workflow-id:`
 * hand-offs, per report of its fan-out.
 *
 * `hunt_continuous_threat_hunt.yaml` (the per-space sweep,
 * `system-security-hunt-continuous-threat-hunt`) runs, per candidate report,
 * in order and each a synchronous `workflow.execute`:
 *   - `find_or_create_investigation` → `system-security-hunt-find-or-create-investigation`
 *   - `hunt` → `system-security-hunt-execute`, which reads the Investigation
 *     the first child minted.
 * Unlike J1/J4/J5 these do not return: the sweep parks in
 * WAITING_FOR_CHILD until each child completes, then reads its output back.
 * The evidence is still the child execution row the engine writes — the
 * workflow id, the parent link and the inputs the child reads — plus the
 * sweep resuming on the child's output: the hunt's `investigationConversationId`
 * is the find-or-create child's output, so that edge can only render if the
 * parent really read the child back. The children are never run here: each is
 * settled COMPLETED with a canned `workflow.output` (`setChildOutput`).
 *
 * Edges of this journey NOT covered at L1: the Worker's synchronous
 * `workflow.execute` of the sweep, which needs the chain runner; the third
 * hand-off of the branch, `package_report` → `system-security-hunt-package-report`
 * (driven here only so the branch finishes; asserted on the T16 follow-up);
 * the branch's closing journal note; and, L2-only, the hunt's own coordinator
 * route, `hunt_package_report.yaml`'s `workflow.executeAsync` of the proposal
 * gate and the gate's approve → action hop (`actionWorkflowId`, kind 2) and
 * the catalog hop (kind 3), which need the proposals service and the action
 * catalog. Fail-closed branches: a blocked index scope selects nothing and
 * starts no child; a failed candidates read starts no child; an empty
 * selection starts no child; a find-or-create child that completes without a
 * conversation id hands the hunt no Investigation.
 */
describe('J3: continuous threat hunt sweep -> find or create Investigation -> hunt (workflow.execute)', () => {
  let fixture: JourneyFixture;

  const REPORT_ID = 'report-1';
  const INVESTIGATION_CONVERSATION_ID = 'inv-1';
  const INDEX_SCOPE_PATH = `/s/${JOURNEY_SPACE_ID}/internal/alertzero/hunt/index_scope`;
  const CANDIDATES_PATH = `/s/${JOURNEY_SPACE_ID}/internal/alertzero/hunt/candidates`;

  const FIND_OR_CREATE_OUTPUT = {
    status: 'success',
    stage: 'find_or_create',
    reason: '',
    investigationConversationId: INVESTIGATION_CONVERSATION_ID,
  };
  const HUNT_OUTPUT = {
    status: 'success',
    headline: 'No confirmed hits',
    hit: false,
    sse_count: 0,
  };
  /** Driven only so the branch finishes; its row is asserted by no test here. */
  const PACKAGE_REPORT_OUTPUT = { status: 'success', summary: 'Packaged 0 findings' };

  const stubRoutes = ({
    indexScopeStatus = 'ok',
    candidateIds = [REPORT_ID],
  }: { indexScopeStatus?: string; candidateIds?: string[] } = {}) => {
    fixture.setRoute(`GET ${INDEX_SCOPE_PATH}`, { body: { status: indexScopeStatus } });
    fixture.setRoute(`POST ${CANDIDATES_PATH}`, { body: { ids: candidateIds, skipped: [] } });
  };

  const stubChildOutputs = () => {
    fixture.setChildOutput(
      JOURNEY_WORKFLOW_IDS.huntFindOrCreateInvestigation,
      FIND_OR_CREATE_OUTPUT
    );
    fixture.setChildOutput(JOURNEY_WORKFLOW_IDS.huntExecute, HUNT_OUTPUT);
    fixture.setChildOutput(JOURNEY_WORKFLOW_IDS.huntPackageReport, PACKAGE_REPORT_OUTPUT);
    fixture.setChildOutput(JOURNEY_WORKFLOW_IDS.journalNote, { noted: true });
  };

  /** A scheduled sweep: no `reportIds`, so the candidates route picks the reports. */
  const runSweep = () =>
    fixture.run(JOURNEY_WORKFLOW_IDS.huntSweep, undefined, { driveChildren: true });

  const childWorkflowIds = () => fixture.children().map((child) => child.workflowId);

  const findOrCreateChild = () => fixture.child(JOURNEY_WORKFLOW_IDS.huntFindOrCreateInvestigation);
  const huntChild = () => fixture.child(JOURNEY_WORKFLOW_IDS.huntExecute);

  beforeEach(() => {
    fixture = createJourneyFixture();
  });

  describe('happy path: index scope ok, one candidate report', () => {
    beforeEach(async () => {
      stubRoutes();
      stubChildOutputs();
      await runSweep();
    });

    it('completes the sweep', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
    });

    it('hands find_or_create_investigation the report and the sweep run id', () => {
      expect(findOrCreateChild()).toMatchObject({
        status: ExecutionStatus.COMPLETED,
        workflowId: JOURNEY_WORKFLOW_IDS.huntFindOrCreateInvestigation,
        inputs: { reportId: REPORT_ID, runId: JOURNEY_PARENT_EXECUTION_ID },
      });
    });

    it('links find_or_create_investigation to the sweep as a sync child of its step', () => {
      expect(findOrCreateChild()).toMatchObject({
        parentWorkflowId: JOURNEY_WORKFLOW_IDS.huntSweep,
        parentWorkflowExecutionId: JOURNEY_PARENT_EXECUTION_ID,
        parentStepId: 'find_or_create_investigation',
        parentWorkflowInvocation: 'sync',
      });
    });

    it('hands the hunt the report, the Investigation the first child minted, the run id and the worker dials', () => {
      expect(huntChild()).toMatchObject({
        status: ExecutionStatus.COMPLETED,
        workflowId: JOURNEY_WORKFLOW_IDS.huntExecute,
        inputs: {
          reportId: REPORT_ID,
          investigationConversationId: INVESTIGATION_CONVERSATION_ID,
          runId: JOURNEY_PARENT_EXECUTION_ID,
          trigger: 'scheduled',
          tier2_when: 'always',
        },
      });
    });

    it('links the hunt to the sweep as a sync child of its step', () => {
      expect(huntChild()).toMatchObject({
        parentWorkflowId: JOURNEY_WORKFLOW_IDS.huntSweep,
        parentWorkflowExecutionId: JOURNEY_PARENT_EXECUTION_ID,
        parentStepId: 'hunt',
        parentWorkflowInvocation: 'sync',
      });
    });

    it('hands both children the sweep identity (run-as-mode: inherit)', () => {
      const findOrCreate = fixture.execution(findOrCreateChild().id);
      const hunt = fixture.execution(huntChild().id);
      expect(findOrCreate?.effectiveIdentity).toEqual(JOURNEY_WORKER_IDENTITY);
      expect(hunt?.effectiveIdentity).toEqual(JOURNEY_WORKER_IDENTITY);
    });

    it('reads both children back: the branch completes on their outputs', () => {
      expect(fixture.stepOutput('find_or_create_investigation')).toEqual(FIND_OR_CREATE_OUTPUT);
      expect(fixture.stepOutput('hunt')).toEqual(HUNT_OUTPUT);
      // `resolve_run_outcome` derives `completed` from the hunt's `status`.
      expect(fixture.stepOutput('resolve_run_outcome')).toMatchObject({
        outcome: 'completed',
      });
    });

    it('starts find_or_create before the hunt, one per child', () => {
      expect(childWorkflowIds()).toEqual([
        JOURNEY_WORKFLOW_IDS.huntFindOrCreateInvestigation,
        JOURNEY_WORKFLOW_IDS.huntExecute,
        JOURNEY_WORKFLOW_IDS.huntPackageReport,
        JOURNEY_WORKFLOW_IDS.journalNote,
      ]);
    });

    it('records exactly the two declared Kibana reads, in sweep order', () => {
      expect(fixture.kibanaCalls()).toEqual([
        { method: 'GET', path: INDEX_SCOPE_PATH, body: undefined, query: undefined },
        {
          method: 'POST',
          path: CANDIDATES_PATH,
          // `report_ids` is the absent manual input; `limit` is the Worker's fixed candidateLimit.
          body: { report_ids: [], limit: 10 },
          query: undefined,
        },
      ]);
    });

    it('counts the report as completed on the sweep telemetry', () => {
      const telemetry = [
        ...fixture.engine.stepExecutionRepositoryMock.stepExecutions.values(),
      ].find((step) => step.stepId === 'report_worker_run_completed');
      expect(telemetry?.input).toMatchObject({
        event: 'worker_run_completed',
        candidates_found: 1,
        items_dispatched: 1,
        source_read_failed: false,
        lookup_failed: false,
        degraded_reason: 'none',
        run_outcome: 'produced',
      });
    });

    it('never runs a child', () => {
      const childIds = fixture.children().map((child) => child.id);
      const childSteps = [
        ...fixture.engine.stepExecutionRepositoryMock.stepExecutions.values(),
      ].filter((step) => childIds.includes(step.workflowRunId));
      expect(childSteps).toHaveLength(0);
    });

    it('rejects a self-client call to a route the table does not declare', async () => {
      const fetch = fixture.engine.dependencies.coreStart.http.selfClient.asScoped(
        fixture.engine.fakeKibanaRequest
      ).fetch as jest.Mock;
      await expect(fetch('/internal/undeclared')).rejects.toThrow(
        'no canned response for GET /internal/undeclared'
      );
    });
  });

  describe('manual sweep naming reportIds', () => {
    beforeEach(async () => {
      stubRoutes();
      stubChildOutputs();
      await fixture.run(
        JOURNEY_WORKFLOW_IDS.huntSweep,
        { reportIds: [REPORT_ID] },
        { driveChildren: true }
      );
    });

    it('hands the hunt the manual trigger mode', () => {
      expect(huntChild().inputs).toMatchObject({ trigger: 'manual' });
    });
  });

  describe('fail closed: the index scope is blocked', () => {
    beforeEach(async () => {
      stubRoutes({ indexScopeStatus: 'blocked' });
      stubChildOutputs();
      await runSweep();
    });

    it('completes without selecting and starts no child', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
      expect(fixture.children()).toHaveLength(0);
      expect(fixture.kibanaCalls().map((call) => `${call.method} ${call.path}`)).toEqual([
        `GET ${INDEX_SCOPE_PATH}`,
      ]);
    });
  });

  describe('fail closed: the index scope read errors', () => {
    beforeEach(async () => {
      stubRoutes();
      fixture.setRoute(`GET ${INDEX_SCOPE_PATH}`, { status: 500, body: { message: 'boom' } });
      stubChildOutputs();
      await runSweep();
    });

    it('treats a route exception like blocked: no selection, no child', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
      expect(fixture.children()).toHaveLength(0);
      expect(fixture.kibanaCalls()).toHaveLength(1);
    });
  });

  describe('fail closed: the candidates read fails', () => {
    beforeEach(async () => {
      stubRoutes();
      fixture.setRoute(`POST ${CANDIDATES_PATH}`, { status: 500, body: { message: 'boom' } });
      stubChildOutputs();
      await runSweep();
    });

    it('completes with no child and flags the read on telemetry', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
      expect(fixture.children()).toHaveLength(0);
      const telemetry = [
        ...fixture.engine.stepExecutionRepositoryMock.stepExecutions.values(),
      ].find((step) => step.stepId === 'report_worker_run_completed');
      expect(telemetry?.input).toMatchObject({
        source_read_failed: true,
        run_outcome: 'failed_source_unavailable',
      });
    });
  });

  describe('fail closed: the selection is empty', () => {
    beforeEach(async () => {
      stubRoutes({ candidateIds: [] });
      stubChildOutputs();
      await runSweep();
    });

    it('completes as an empty sweep and starts no child', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
      expect(fixture.children()).toHaveLength(0);
      const telemetry = [
        ...fixture.engine.stepExecutionRepositoryMock.stepExecutions.values(),
      ].find((step) => step.stepId === 'report_worker_run_completed');
      expect(telemetry?.input).toMatchObject({
        candidates_found: 0,
        run_outcome: 'empty_nothing_pending',
      });
    });
  });

  describe('fail closed: find-or-create completes without an Investigation', () => {
    beforeEach(async () => {
      stubRoutes();
      stubChildOutputs();
      fixture.setChildOutput(JOURNEY_WORKFLOW_IDS.huntFindOrCreateInvestigation, {
        status: 'failed',
        stage: 'find_or_create',
        reason: 'Investigation could not be created',
      });
      await runSweep();
    });

    it('still hands the report to the hunt, with no Investigation conversation', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
      // The sweep has no branch-level conditional for this (the branch body
      // rejects flow control), so the hunt child is started regardless and
      // gates its own coordinator call on the empty conversation id.
      expect(huntChild().inputs).toMatchObject({
        reportId: REPORT_ID,
        investigationConversationId: '',
      });
    });

    it('marks the branch partial only if the hunt reports so; here the canned hunt succeeds', () => {
      expect(fixture.stepOutput('resolve_run_outcome')).toMatchObject({ outcome: 'completed' });
    });
  });

  describe('fail closed: the hunt child fails', () => {
    beforeEach(async () => {
      stubRoutes();
      stubChildOutputs();
      const executeWorkflow = fixture.engine.workflowsExecutionEngineMock
        .executeWorkflow as jest.Mock;
      const realExecute = executeWorkflow.getMockImplementation();
      executeWorkflow.mockImplementation(
        async (workflow: { id: string; yaml: string }, context: Record<string, unknown>) => {
          if (workflow.id === JOURNEY_WORKFLOW_IDS.huntExecute) {
            throw new Error('hunt-execute disabled');
          }
          return realExecute?.(workflow, context);
        }
      );
      await runSweep();
    });

    it('records no hunt row, marks the branch failed and completes the sweep', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
      expect(fixture.children().map((child) => child.workflowId)).not.toContain(
        JOURNEY_WORKFLOW_IDS.huntExecute
      );
      // A failed start is not a failed child output: the branch body has no
      // on-failure here, so it stops at the hunt step and derives no outcome.
      expect(fixture.stepOutput('resolve_run_outcome')).toBeUndefined();
      const huntStep = [...fixture.engine.stepExecutionRepositoryMock.stepExecutions.values()].find(
        (step) => step.stepId === 'hunt'
      );
      expect(huntStep?.error?.message).toContain('hunt-execute disabled');
      const telemetry = [
        ...fixture.engine.stepExecutionRepositoryMock.stepExecutions.values(),
      ].find((step) => step.stepId === 'report_worker_run_completed');
      expect(telemetry?.input).toMatchObject({ run_outcome: 'failed_all_items' });
    });
  });
});
