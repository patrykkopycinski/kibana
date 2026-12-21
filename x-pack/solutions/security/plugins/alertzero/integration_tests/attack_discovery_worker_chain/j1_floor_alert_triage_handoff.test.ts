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
 * J1, L1: the Alert Triage sweep's `workflow-id:` hand-off to its batch.
 *
 * `floor_alert_triage.yaml` `start_batch` is a `workflow.executeAsync` to
 * `system-security-floor-alert-triage-batch`. The sweep does not wait for the
 * batch, so the evidence is the child execution row the real engine writes:
 * the workflow id, the parent link, and the inputs the batch reads. The batch
 * is never run here.
 *
 * Edges of this journey NOT covered at L1 (they are L2-only): the batch's own
 * `workflow.execute` to `system-security-floor-alert-analysis`, the batch's
 * `workflow.executeAsync` to the triage review, and the approve → action hop
 * (`actionWorkflowId`, kind 2), which needs the proposals service and the
 * action catalog. Fail-closed branch: headroom `behind` starts no batch.
 */
describe('J1: floor alert triage sweep -> batch (workflow.executeAsync)', () => {
  let fixture: JourneyFixture;

  /** The sweep's one `kibana.request` (the standalone analysis' tag prefix). */
  const stubTagPrefixRoute = () =>
    fixture.setRoute(
      `GET /s/${JOURNEY_SPACE_ID}/internal/security_solution/alert_analysis_workflow/runtime_config`,
      { body: { tagPrefix: 'alert-analysis' } }
    );

  /** `kibana.SetAlertTags` → `POST /s/<space>/api/detection_engine/signals/tags`. */
  const stubAlertTagsRoute = () =>
    fixture.setRoute(`POST /s/${JOURNEY_SPACE_ID}/api/detection_engine/signals/tags`, {
      body: { updated: 2 },
    });

  beforeEach(() => {
    fixture = createJourneyFixture();
    stubTagPrefixRoute();
    stubAlertTagsRoute();
    fixture.setHeadroom('ok');
    fixture.setPlannedBatches([
      { rule_id: 'rule-1', rule_name: 'Rule one', alert_ids: ['alert-1', 'alert-2'] },
    ]);
  });

  describe('happy path: headroom ok, one planned batch', () => {
    beforeEach(async () => {
      await fixture.run(JOURNEY_WORKFLOW_IDS.floorAlertTriage);
    });

    it('completes the sweep without waiting for the batch', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
    });

    it('starts exactly one batch execution, pending, with the planned inputs', () => {
      const batch = fixture.child(JOURNEY_WORKFLOW_IDS.floorAlertTriageBatch);
      expect(batch.status).toBe(ExecutionStatus.PENDING);
      expect(batch.inputs).toEqual({
        rule_id: 'rule-1',
        rule_name: 'Rule one',
        alert_ids: ['alert-1', 'alert-2'],
        autonomy: 'supervised',
        confidence_floor: 0.85,
      });
    });

    it('links the batch to the sweep as an async child of start_batch', () => {
      const batch = fixture.child(JOURNEY_WORKFLOW_IDS.floorAlertTriageBatch);
      expect(batch).toMatchObject({
        parentWorkflowId: JOURNEY_WORKFLOW_IDS.floorAlertTriage,
        parentWorkflowExecutionId: JOURNEY_PARENT_EXECUTION_ID,
        parentStepId: 'start_batch',
        parentWorkflowInvocation: 'async',
      });
    });

    it('hands the batch the sweep identity (run-as-mode: inherit)', () => {
      const row = fixture.execution(fixture.child(JOURNEY_WORKFLOW_IDS.floorAlertTriageBatch).id);
      expect(row?.effectiveIdentity).toEqual(JOURNEY_WORKER_IDENTITY);
    });

    it('records the execution id on the batch alerts as az:triage_exec:<id>', () => {
      const batch = fixture.child(JOURNEY_WORKFLOW_IDS.floorAlertTriageBatch);
      expect(fixture.kibanaCalls()).toEqual([
        {
          method: 'GET',
          path: `/s/${JOURNEY_SPACE_ID}/internal/security_solution/alert_analysis_workflow/runtime_config`,
          body: undefined,
          query: undefined,
        },
        {
          method: 'POST',
          path: `/s/${JOURNEY_SPACE_ID}/api/detection_engine/signals/tags`,
          body: {
            ids: ['alert-1', 'alert-2'],
            tags: { tags_to_add: [`az:triage_exec:${batch.id}`], tags_to_remove: [] },
          },
          query: undefined,
        },
      ]);
    });

    it('emits the planned numbers on the sweep output', () => {
      expect(fixture.output()).toMatchObject({
        skip_reason: 'none',
        planned_batches: 1,
        claimed_alerts: 2,
      });
    });

    it('never runs the batch', () => {
      const batchSteps = [
        ...fixture.engine.stepExecutionRepositoryMock.stepExecutions.values(),
      ].filter(
        (step) =>
          step.workflowRunId === fixture.child(JOURNEY_WORKFLOW_IDS.floorAlertTriageBatch).id
      );
      expect(batchSteps).toHaveLength(0);
    });
  });

  describe('fail closed: Task Manager behind', () => {
    beforeEach(async () => {
      fixture.setHeadroom('behind');
      await fixture.run(JOURNEY_WORKFLOW_IDS.floorAlertTriage);
    });

    it('completes the sweep with skip_reason tm_behind', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
      expect(fixture.output()).toMatchObject({ skip_reason: 'tm_behind', planned_batches: 0 });
    });

    it('starts no batch and tags no alert', () => {
      expect(fixture.children()).toHaveLength(0);
      expect(fixture.kibanaCalls().map((call) => `${call.method} ${call.path}`)).toEqual([
        `GET /s/${JOURNEY_SPACE_ID}/internal/security_solution/alert_analysis_workflow/runtime_config`,
      ]);
    });
  });

  describe('fail closed: nothing pending', () => {
    beforeEach(async () => {
      fixture.setPlannedBatches([]);
      await fixture.run(JOURNEY_WORKFLOW_IDS.floorAlertTriage);
    });

    it('starts no batch when the plan is empty', () => {
      expect(fixture.output()).toMatchObject({ skip_reason: 'nothing_pending' });
      expect(fixture.children()).toHaveLength(0);
      expect(fixture.kibanaCalls()).toHaveLength(1);
    });
  });

  describe('fail closed: the tag write fails, the batch is cancelled', () => {
    beforeEach(async () => {
      fixture.setRoute(`POST /s/${JOURNEY_SPACE_ID}/api/detection_engine/signals/tags`, {
        status: 500,
        body: { message: 'boom' },
      });
      fixture.setRoute(
        `POST /s/${JOURNEY_SPACE_ID}/api/workflows/executions/${JOURNEY_WORKFLOW_IDS.floorAlertTriageBatch}-child-1/cancel`,
        { body: { acknowledged: true } }
      );
      await fixture.run(JOURNEY_WORKFLOW_IDS.floorAlertTriage);
    });

    it('retries the tag write 3 times, then cancels the unlinked batch and completes', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
      expect(fixture.kibanaCalls().map((call) => `${call.method} ${call.path}`)).toEqual([
        `GET /s/${JOURNEY_SPACE_ID}/internal/security_solution/alert_analysis_workflow/runtime_config`,
        // One attempt plus the three retries the YAML declares.
        ...Array(4).fill(`POST /s/${JOURNEY_SPACE_ID}/api/detection_engine/signals/tags`),
        `POST /s/${JOURNEY_SPACE_ID}/api/workflows/executions/${JOURNEY_WORKFLOW_IDS.floorAlertTriageBatch}-child-1/cancel`,
      ]);
    });
  });
});
