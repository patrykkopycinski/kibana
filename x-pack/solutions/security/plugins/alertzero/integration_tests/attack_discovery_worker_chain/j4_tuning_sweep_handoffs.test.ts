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
 * J4, L1: the Detection Rule Tuning sweep's two `workflow-id:` hand-offs.
 *
 * `tuning_sweep.yaml` (the per-space sweep, `system-security-rule-tuning-worker`)
 * starts, without waiting:
 *   - `abort_stale_proposals` → `system-security-rule-abort-stale-proposals`
 *   - `run_reviews/run_review` → `system-security-rule-tuning-review`, one per
 *     rule both the FP-rate screen and the FP harvest returned.
 * Both are `workflow.executeAsync`, so the evidence is the child execution row
 * the engine writes: the workflow id, the parent link and the inputs the child
 * reads. The children are never run here.
 *
 * Edges of this journey NOT covered at L1: the Worker's synchronous
 * `workflow.execute` of the sweep (`rule_tuning_worker.yaml` →
 * `system-security-rule-tuning-worker`), which parks the Worker until Task
 * Manager resumes it and needs the chain runner; and, L2-only, the review's
 * approve → action hop (`actionWorkflowId`, kind 2), which needs the proposals
 * service and the action catalog, and the catalog hop (kind 3). Fail-closed
 * branches: the enabled-rule list failing fails the sweep after the abort and
 * before any review, a rule the screen drops gets no review, and a failed
 * review start does not stop the sweep.
 *
 * One shipped-behaviour finding this file pins rather than asserts as correct
 * (the YAML is out of this test's scope): `resolve_totals` comes back empty, so
 * every review starts with `total_alert_count` and `total_fp_count` at their
 * `default: 0` instead of the screen row's counts. The cause is not established
 * yet. The `it.failing` case below asserts the intended totals and turns red
 * once the defect is fixed.
 */
describe('J4: detection rule tuning sweep hand-offs (workflow.executeAsync)', () => {
  let fixture: JourneyFixture;

  const RULE_UUID = 'rule-tuning-1';
  const RULE_REVISION = 3;
  const REVISION_KEY = `,${RULE_UUID}@${RULE_REVISION},`;
  const LAST_FP_AT = '2026-12-20T10:00:00.000Z';
  const ESQL_PATH = '/_query';

  /** Liquid's `url_encode` writes spaces as `+`; the recorded path does too. */
  const ACTIVE_REVIEWS_PATH = `/s/${JOURNEY_SPACE_ID}/api/workflows/workflow/${JOURNEY_WORKFLOW_IDS.tuningReview}/executions?statuses=pending&statuses=waiting&statuses=waiting_for_input&statuses=waiting_for_child&statuses=running&statuses=queued&size=100`;
  const ENABLED_RULES_PATH = `/s/${JOURNEY_SPACE_ID}/api/alerting/rules/_find?filter=alert.attributes.enabled%3A+true+and+alert.attributes.consumer%3A+siem&per_page=10000&fields=revision`;

  /** A `_query` response: ES|QL rows arrive as positional `values` arrays. */
  const esqlResponse = (values: unknown[][]) => ({
    took: 1,
    timed_out: false,
    columns: [],
    values,
  });

  /** The enabled-rule list (`_find`) body: one enabled siem rule at one revision. */
  const enabledRulesBody = () => ({
    page: 1,
    per_page: 10000,
    total: 1,
    data: [{ id: RULE_UUID, revision: RULE_REVISION }],
  });

  /** `screen_rule_fp_rates` rows: KEEP uuid, total_count, fp_count, rule_revision_key. */
  const screenResponse = () => esqlResponse([[RULE_UUID, 40, 30, REVISION_KEY]]);

  /** `harvest_fp_alerts_by_rule` rows: KEEP uuid, fp_count, last_fp_at, alert_ids, rule_revision_key. */
  const harvestResponse = () =>
    esqlResponse([[RULE_UUID, 12, LAST_FP_AT, ['alert-fp-1', 'alert-fp-2'], REVISION_KEY]]);

  const stubRoutes = ({ enabledRulesStatus }: { enabledRulesStatus?: number } = {}) => {
    fixture.setRoute(`GET ${ACTIVE_REVIEWS_PATH}`, { body: { results: [] } });
    fixture.setRoute(`GET ${ENABLED_RULES_PATH}`, {
      status: enabledRulesStatus,
      body: enabledRulesBody(),
    });
  };

  /**
   * A fresh fixture with both Kibana routes declared and nothing queued for ES|QL:
   * responses are consumed in order, so each branch queues its own.
   */
  const newFixtureWithRoutes = () => {
    fixture = createJourneyFixture();
    stubRoutes();
  };

  /** The happy-path reads: the screen, then the harvest, each answering one rule. */
  const stubOneRuleReads = () => {
    fixture.setEsResponse(ESQL_PATH, screenResponse());
    fixture.setEsResponse(ESQL_PATH, harvestResponse());
  };

  const runSweep = () => fixture.run(JOURNEY_WORKFLOW_IDS.tuningSweep);

  const childWorkflowIds = () => fixture.children().map((child) => child.workflowId);

  const esqlBodies = () =>
    fixture
      .esCalls()
      .filter((call) => call.path === ESQL_PATH)
      .map((call) => call.body as Record<string, any>);

  /** Makes `executeWorkflow` throw for one child id, leaving every other child real. */
  const failChildStart = (workflowId: string) => {
    const executeWorkflow = fixture.engine.workflowsExecutionEngineMock
      .executeWorkflow as jest.Mock;
    const realExecute = executeWorkflow.getMockImplementation();
    executeWorkflow.mockImplementation(
      async (workflow: { id: string; yaml: string }, context: Record<string, unknown>) => {
        if (workflow.id === workflowId) {
          throw new Error(`${workflowId} disabled`);
        }
        return realExecute?.(workflow, context);
      }
    );
  };

  /** A fresh fixture, nothing stubbed yet; each branch stubs and runs its own sweep. */
  beforeEach(() => {
    fixture = createJourneyFixture();
  });

  describe('happy path: one enabled rule with false positives', () => {
    beforeEach(async () => {
      newFixtureWithRoutes();
      stubOneRuleReads();
      await runSweep();
    });

    it('completes the sweep without waiting for either child', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
    });

    it('starts the stale-proposal abort as an async child of abort_stale_proposals', () => {
      expect(fixture.child(JOURNEY_WORKFLOW_IDS.abortStaleProposals)).toMatchObject({
        status: ExecutionStatus.PENDING,
        workflowId: JOURNEY_WORKFLOW_IDS.abortStaleProposals,
        parentWorkflowId: JOURNEY_WORKFLOW_IDS.tuningSweep,
        parentWorkflowExecutionId: JOURNEY_PARENT_EXECUTION_ID,
        parentStepId: 'abort_stale_proposals',
        parentWorkflowInvocation: 'async',
        inputs: {
          action_workflow_ids: [
            'system-alertzero-action-edit-rule',
            'system-alertzero-action-add-rule-exception',
          ],
          author_name: 'Rule Tuning worker',
        },
      });
    });

    it('starts the tuning review as an async child of run_review with the harvest inputs', () => {
      expect(fixture.child(JOURNEY_WORKFLOW_IDS.tuningReview)).toEqual({
        id: `${JOURNEY_WORKFLOW_IDS.tuningReview}-child-2`,
        status: ExecutionStatus.PENDING,
        workflowId: JOURNEY_WORKFLOW_IDS.tuningReview,
        parentWorkflowId: JOURNEY_WORKFLOW_IDS.tuningSweep,
        parentWorkflowExecutionId: JOURNEY_PARENT_EXECUTION_ID,
        // `parentStepId` is the foreach's inner step, where the `workflow-id:` sits.
        parentStepId: 'run_review',
        parentWorkflowInvocation: 'async',
        inputs: {
          rule_uuid: RULE_UUID,
          fp_count: 12,
          last_fp_at: LAST_FP_AT,
          alert_ids: ['alert-fp-1', 'alert-fp-2'],
          // Asserted by the `it.failing` case below.
          total_alert_count: expect.any(Number),
          total_fp_count: expect.any(Number),
          autonomy_level: 'assisted',
          analysis_window_days: 7,
          preview_invocation_count: 2,
          parent_run_id: JOURNEY_PARENT_EXECUTION_ID,
        },
      });
    });

    // Known shipped defect (see the file header): `resolve_totals` comes back
    // empty, so both totals arrive as 0. Turns red once it is fixed: then make
    // this a plain `it`.
    it.failing('hands the review the screen row totals', () => {
      expect(fixture.child(JOURNEY_WORKFLOW_IDS.tuningReview).inputs).toMatchObject({
        total_alert_count: 40,
        total_fp_count: 30,
      });
    });

    it('hands both children the sweep identity (run-as-mode: inherit)', () => {
      const abort = fixture.execution(fixture.child(JOURNEY_WORKFLOW_IDS.abortStaleProposals).id);
      const review = fixture.execution(fixture.child(JOURNEY_WORKFLOW_IDS.tuningReview).id);
      expect(abort?.effectiveIdentity).toEqual(JOURNEY_WORKER_IDENTITY);
      expect(review?.effectiveIdentity).toEqual(JOURNEY_WORKER_IDENTITY);
    });

    it('starts exactly the two children, abort first', () => {
      expect(childWorkflowIds()).toEqual([
        JOURNEY_WORKFLOW_IDS.abortStaleProposals,
        JOURNEY_WORKFLOW_IDS.tuningReview,
      ]);
    });

    it('records exactly the two declared Kibana reads, in sweep order', () => {
      expect(fixture.kibanaCalls()).toEqual([
        { method: 'GET', path: ACTIVE_REVIEWS_PATH, body: undefined, query: undefined },
        { method: 'GET', path: ENABLED_RULES_PATH, body: undefined, query: undefined },
      ]);
    });

    it('screens, then harvests, scoped to the enabled rule', () => {
      const bodies = esqlBodies();
      expect(bodies).toHaveLength(2);
      expect(bodies[0].query).toContain(
        '| KEEP `kibana.alert.rule.uuid`, total_count, fp_count, rule_revision_key'
      );
      expect(bodies[1].query).toContain(
        '| KEEP `kibana.alert.rule.uuid`, fp_count, last_fp_at, alert_ids, rule_revision_key'
      );
      // Both reads run the 7-day window over the enabled rule only.
      expect(bodies[0].filter.bool.filter[0].range['@timestamp'].gte).toBe('now-7d');
      expect(bodies[0].filter.bool.filter[1].terms['kibana.alert.rule.uuid']).toEqual([RULE_UUID]);
      expect(bodies[1].filter.bool.filter[0]).toEqual(bodies[0].filter.bool.filter[0]);
      // The harvest's filter adds its false-positive clause before the rule scope.
      expect(bodies[1].filter.bool.filter[2].terms['kibana.alert.rule.uuid']).toEqual([RULE_UUID]);
      for (const body of bodies) {
        expect(body.query).toContain(`FROM .alerts-security.alerts-${JOURNEY_SPACE_ID}`);
      }
    });

    it('emits the started review on the sweep output', () => {
      expect(fixture.output()).toMatchObject({
        reviews_requested: 1,
        reviews_in_flight: 0,
        harvest_failed: false,
        lookup_failed: false,
      });
    });

    it('never runs either child', () => {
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

  describe('fail closed: the enabled-rule list cannot be read', () => {
    beforeEach(async () => {
      stubRoutes({ enabledRulesStatus: 500 });
      await runSweep();
    });

    it('still starts the abort, then fails the sweep before any review', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.FAILED);
      expect(childWorkflowIds()).toEqual([JOURNEY_WORKFLOW_IDS.abortStaleProposals]);
      expect(fixture.output()).toMatchObject({
        harvest_failed: true,
        lookup_failed: false,
        reviews_requested: 0,
      });
    });

    it('runs neither ES|QL read', () => {
      expect(fixture.esCalls()).toHaveLength(0);
    });
  });

  describe('fail closed: the screen returns no rule', () => {
    beforeEach(async () => {
      newFixtureWithRoutes();
      fixture.setEsResponse(ESQL_PATH, esqlResponse([]));
      await runSweep();
    });

    it('starts the abort but no review, and completes', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
      expect(fixture.output()).toMatchObject({ reviews_requested: 0, harvest_failed: false });
      expect(childWorkflowIds()).toEqual([JOURNEY_WORKFLOW_IDS.abortStaleProposals]);
    });
  });

  describe('fail closed: a rule the screen drops is not reviewed', () => {
    beforeEach(async () => {
      newFixtureWithRoutes();
      fixture.setEsResponse(ESQL_PATH, esqlResponse([]));
      // The canned harvest row is never read: the screen's empty count skips it.
      fixture.setEsResponse(ESQL_PATH, harvestResponse());
      await runSweep();
    });

    it('starts the abort but no review, skips the harvest, and completes', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
      expect(esqlBodies()).toHaveLength(1);
      expect(fixture.output()).toMatchObject({ reviews_requested: 0, harvest_failed: false });
      expect(childWorkflowIds()).toEqual([JOURNEY_WORKFLOW_IDS.abortStaleProposals]);
    });
  });

  describe('fail closed: the screen fails', () => {
    beforeEach(async () => {
      newFixtureWithRoutes();
      fixture.setEsResponse(ESQL_PATH, new Error('esql unavailable'));
      await runSweep();
    });

    it('skips the harvest and fails the sweep after the abort', () => {
      expect(esqlBodies()).toHaveLength(1);
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.FAILED);
      expect(fixture.output()).toMatchObject({ harvest_failed: true, reviews_requested: 0 });
      expect(childWorkflowIds()).toEqual([JOURNEY_WORKFLOW_IDS.abortStaleProposals]);
    });
  });

  describe('fail closed: the review start fails, the sweep goes on', () => {
    beforeEach(async () => {
      newFixtureWithRoutes();
      stubOneRuleReads();
      failChildStart(JOURNEY_WORKFLOW_IDS.tuningReview);
      await runSweep();
    });

    it('completes the sweep with the abort started and no review row', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
      expect(fixture.output()).toMatchObject({ reviews_requested: 1, harvest_failed: false });
      expect(childWorkflowIds()).toEqual([JOURNEY_WORKFLOW_IDS.abortStaleProposals]);
    });
  });

  describe('fail closed: the abort start fails, the sweep goes on', () => {
    beforeEach(async () => {
      newFixtureWithRoutes();
      stubOneRuleReads();
      failChildStart(JOURNEY_WORKFLOW_IDS.abortStaleProposals);
      await runSweep();
    });

    it('completes the sweep and still starts the review', () => {
      expect(fixture.parentExecution()?.status).toBe(ExecutionStatus.COMPLETED);
      expect(childWorkflowIds()).toEqual([JOURNEY_WORKFLOW_IDS.tuningReview]);
    });
  });
});
