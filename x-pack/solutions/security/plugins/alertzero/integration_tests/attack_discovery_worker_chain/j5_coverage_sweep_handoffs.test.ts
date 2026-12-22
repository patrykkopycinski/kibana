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
 * J5, L1: the Detection Coverage sweep's two `workflow-id:` hand-offs.
 *
 * `coverage_sweep.yaml` (the per-space sweep, `system-security-coverage-worker`)
 * starts, without waiting:
 *   - `abort_stale_proposals` → `system-security-rule-abort-stale-proposals`
 *   - `start_reviews/run_review` → `system-security-coverage-review`, one per
 *     pending indicator the gap search returned.
 * Both are `workflow.executeAsync`, so the evidence is the child execution row
 * the engine writes: the workflow id, the parent link and the inputs the child
 * reads. The children are never run here.
 *
 * Edges of this journey NOT covered at L1: the Worker's synchronous
 * `workflow.execute` of the sweep (`coverage.yaml` → `system-security-coverage-
 * worker`), which parks the Worker until Task Manager resumes it and needs the
 * chain runner; and, L2-only, the review's approve → action hop
 * (`actionWorkflowId`, kind 2), which needs the proposals service and the action
 * catalog, and the catalog hop (kind 3). Fail-closed branches: a precondition
 * that cannot be read fails the sweep before any hand-off, an empty gap search
 * starts no review, and a failed abort start does not stop the reviews.
 */
describe('J5: detection coverage sweep hand-offs (workflow.executeAsync)', () => {
  let fixture: JourneyFixture;

  const KI_ID = 'ki-coverage-1';
  const AI_INDEX_ID = 'security-coverage';

  /** The gap search's response: the pending indicators the sweep may review. */
  const searchResponse = (kiIds: string[]) => ({
    took: 1,
    timed_out: false,
    _shards: { total: 1, successful: 1, skipped: 0, failed: 0 },
    hits: {
      hits: kiIds.map((_id) => ({ _id, _score: null })),
      total: { value: kiIds.length, relation: 'eq' },
    },
  });

  const stubPreconditions = (kiIds: string[] = [KI_ID]) => {
    fixture.setRoute(`GET /s/${JOURNEY_SPACE_ID}/api/context_engine/ai_index/${AI_INDEX_ID}`, {
      body: { id: AI_INDEX_ID },
    });
    fixture.setRoute(
      `GET /s/${JOURNEY_SPACE_ID}/internal/alertzero/watches/system-security-watch-detection`,
      {
        body: { id: 'system-security-watch-detection' },
      }
    );
    fixture.setRoute(
      `GET /s/${JOURNEY_SPACE_ID}/api/workflows/workflow/${JOURNEY_WORKFLOW_IDS.coverageReview}/executions?statuses=pending&statuses=queued&statuses=waiting&statuses=waiting_for_input&statuses=waiting_for_child&statuses=running&size=100`,
      { body: { results: [] } }
    );
    fixture.setEsResponse(`/ai-index-idx-${AI_INDEX_ID}/_search`, searchResponse(kiIds));
  };

  /** A fresh fixture whose gap search returns exactly `kiIds` (default: none). */
  const newFixtureSearching = (kiIds: string[] = []) => {
    fixture = createJourneyFixture();
    stubPreconditions(kiIds);
  };

  beforeEach(() => {
    newFixtureSearching([KI_ID]);
  });

  const runSweep = () =>
    fixture.run(JOURNEY_WORKFLOW_IDS.coverageSweep, {
      ai_index_id: AI_INDEX_ID,
      autonomy_level: 'assisted',
    });

  describe('happy path: one pending indicator', () => {
    beforeEach(async () => {
      await runSweep();
    });

    it('completes the sweep without waiting for either child', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
    });

    it('starts the stale-proposal abort as an async child of abort_stale_proposals', () => {
      expect(fixture.child(JOURNEY_WORKFLOW_IDS.abortStaleProposals)).toMatchObject({
        status: ExecutionStatus.PENDING,
        workflowId: JOURNEY_WORKFLOW_IDS.abortStaleProposals,
        parentWorkflowId: JOURNEY_WORKFLOW_IDS.coverageSweep,
        parentWorkflowExecutionId: JOURNEY_PARENT_EXECUTION_ID,
        parentStepId: 'abort_stale_proposals',
        parentWorkflowInvocation: 'async',
        inputs: {
          action_workflow_ids: [
            'system-alertzero-action-enable-rule',
            'system-alertzero-action-install-prebuilt-rule',
          ],
          author_name: 'Rule Coverage worker',
        },
      });
    });

    it('starts the coverage review as an async child of start_reviews', () => {
      // `parentStepId` is the foreach's inner step, where the `workflow-id:` sits.
      expect(fixture.child(JOURNEY_WORKFLOW_IDS.coverageReview)).toMatchObject({
        status: ExecutionStatus.PENDING,
        workflowId: JOURNEY_WORKFLOW_IDS.coverageReview,
        parentWorkflowId: JOURNEY_WORKFLOW_IDS.coverageSweep,
        parentWorkflowExecutionId: JOURNEY_PARENT_EXECUTION_ID,
        parentStepId: 'start_review',
        parentWorkflowInvocation: 'async',
        inputs: {
          ki_id: KI_ID,
          ai_index_id: AI_INDEX_ID,
          autonomy_level: 'assisted',
        },
      });
    });

    it('hands both children the sweep identity (run-as-mode: inherit)', () => {
      const abort = fixture.execution(fixture.child(JOURNEY_WORKFLOW_IDS.abortStaleProposals).id);
      const review = fixture.execution(fixture.child(JOURNEY_WORKFLOW_IDS.coverageReview).id);
      expect(abort?.effectiveIdentity).toEqual(JOURNEY_WORKER_IDENTITY);
      expect(review?.effectiveIdentity).toEqual(JOURNEY_WORKER_IDENTITY);
    });

    it('starts exactly the two children, abort first', () => {
      expect(fixture.children().map((child) => child.workflowId)).toEqual([
        JOURNEY_WORKFLOW_IDS.abortStaleProposals,
        JOURNEY_WORKFLOW_IDS.coverageReview,
      ]);
    });

    it('emits one review started on the sweep output', () => {
      expect(fixture.output()).toMatchObject({
        pending: 1,
        started: 1,
        in_flight: 0,
        search_failed: false,
      });
    });

    it('never runs either child', () => {
      const childIds = fixture.children().map((child) => child.id);
      const childSteps = [
        ...fixture.engine.stepExecutionRepositoryMock.stepExecutions.values(),
      ].filter((step) => childIds.includes(step.workflowRunId));
      expect(childSteps).toHaveLength(0);
    });
  });

  describe('fail closed: no pending indicator', () => {
    beforeEach(async () => {
      newFixtureSearching([]);
      await runSweep();
    });

    it('starts the abort but no review', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
      expect(fixture.output()).toMatchObject({ pending: 0, started: 0 });
      expect(fixture.children().map((child) => child.workflowId)).toEqual([
        JOURNEY_WORKFLOW_IDS.abortStaleProposals,
      ]);
      expect(fixture.output()).toMatchObject({ started: 0 });
    });
  });

  describe('fail closed: the AlertZero precondition cannot be read', () => {
    beforeEach(async () => {
      fixture.setRoute(
        `GET /s/${JOURNEY_SPACE_ID}/internal/alertzero/watches/system-security-watch-detection`,
        {
          status: 500,
          body: { message: 'boom' },
        }
      );
      await runSweep();
    });

    it('fails the sweep before any hand-off', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.FAILED);
      expect(fixture.children()).toHaveLength(0);
    });
  });

  describe('fail closed: the abort start fails, the sweep goes on', () => {
    beforeEach(async () => {
      const executeWorkflow = fixture.engine.workflowsExecutionEngineMock
        .executeWorkflow as jest.Mock;
      const realExecute = executeWorkflow.getMockImplementation();
      executeWorkflow.mockImplementation(
        async (workflow: { id: string; yaml: string }, context: Record<string, unknown>) => {
          if (workflow.id === JOURNEY_WORKFLOW_IDS.abortStaleProposals) {
            throw new Error('abort workflow disabled');
          }
          return realExecute?.(workflow, context);
        }
      );
      await runSweep();
    });

    it('completes the sweep and still starts the review', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
      expect(fixture.children().map((child) => child.workflowId)).toEqual([
        JOURNEY_WORKFLOW_IDS.coverageReview,
      ]);
    });
  });
});
