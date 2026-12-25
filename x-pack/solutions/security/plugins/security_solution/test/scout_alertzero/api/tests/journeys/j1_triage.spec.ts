/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { readFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { expect } from '@kbn/scout-security/api';
import type { ApiClientFixture, EsClient } from '@kbn/scout-security';
import { createLlmProxy, type LlmProxy } from '@kbn/ftr-llm-proxy';
import type { ToolingLog } from '@kbn/tooling-log';
import {
  assertJourney,
  decide,
  descendantsOfRoot,
  followChain,
  type IncidentProposal,
  poll,
  proposalsFor,
  readChain,
  runsOf,
  seedIncident,
  startScriptedModel,
  withWorker,
  writeCompleteRunRecord,
  type ChainTrace,
  type ForcedToolArgsPicker,
  type ScriptedModel,
  type SpaceArgs,
} from '@kbn/alertzero-journey-harness';
import {
  ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID,
  SYSTEM_SECURITY_WORKER_FLOOR_ALERT_TRIAGE_ID,
} from '@kbn/alertzero-common';
import {
  apiTest,
  deleteSpaceAlertsIndex,
  enableAlertZeroInSpace,
  getPlaywrightTagsFor,
  pinModelToProxy,
  runCleanupSteps,
  setDefaultIndexInSpace,
  withHuntHeaders,
} from '../../fixtures';
import {
  ALERTS_INDEX_PATTERN,
  classificationReply,
  j1AlertDocuments,
  J1_ALERT_COUNT,
  J1_WORKFLOWS,
  newRuleId,
  readAlertStates,
  type AlertState,
} from '../../fixtures/journeys/j1';

const WORKER_ID = SYSTEM_SECURITY_WORKER_FLOOR_ALERT_TRIAGE_ID;
/** The feature the classification step resolves its connector through. */
const MODEL_FEATURES = [ALERTZERO_EFFICIENT_INFERENCE_FEATURE_ID] as const;
/** The first sweep of a freshly enabled worker; its schedule is 24h, so it never runs twice. */
const FIRST_EXECUTION_LIMIT_MS = 90_000;
/** The sweep starts its batches without waiting, so this is the wait for the batches to settle. */
const CHAIN_TIMEOUT_MS = 150_000;
/** The review parks at its gate until the spec decides; after that its remaining steps run. */
const DECISION_TIMEOUT_MS = 90_000;
const RUN_RECORD_DIR = path.join(os.tmpdir(), 'az-journey-j1');
/**
 * The five-minute limit of one test. It is below the sum of the inner waits (template 180s, first
 * run 90s, chain 150s, then decision and teardown), so on a host that is slow in several of them the
 * test ends in Playwright's generic timeout instead of the named poll error.
 */
const TEST_TIMEOUT_MS = 300_000;

type Space = SpaceArgs & { apiClient: ApiClientFixture };

interface Spaces {
  create: (arg: { id: string; name: string }) => Promise<unknown>;
  delete: (id: string) => Promise<unknown>;
}

/** What a test needs next to the space: the clients and the scripted model's proxy. */
interface Setup {
  space: Space;
  esClient: EsClient;
  spaces: Spaces;
  proxy: LlmProxy;
  log: ToolingLog;
}

const proxyPort = (proxy: LlmProxy): number => {
  const address = proxy.server.address();
  if (address && typeof address !== 'string') {
    return address.port;
  }
  throw new Error('The LLM proxy does not listen on a TCP port');
};

/** Enables AlertZero, the alerts data view and the proxy-backed model in a new space. */
const setupSpace = async ({ space, proxy, spaces }: Setup): Promise<void> => {
  await spaces.create({ id: space.spaceId, name: space.spaceId });
  await enableAlertZeroInSpace(space);
  await setDefaultIndexInSpace({
    apiClient: space.apiClient,
    headers: space.headers,
    spaceId: space.spaceId,
    patterns: [ALERTS_INDEX_PATTERN],
  });
  await pinModelToProxy({ ...space, proxyPort: proxyPort(proxy), featureIds: MODEL_FEATURES });
};

const cleanupSpace = async ({ space, esClient, spaces }: Setup): Promise<void> =>
  runCleanupSteps([
    { name: 'alerts index', run: () => deleteSpaceAlertsIndex(esClient, space.spaceId) },
    { name: 'space', run: () => spaces.delete(space.spaceId) },
  ]);

const requestText = (body: { messages?: Array<{ content?: unknown }> }): string =>
  (body.messages ?? [])
    .map(({ content }) => (typeof content === 'string' ? content : JSON.stringify(content)))
    .join('\n');

/** The forced `extract_structured_response` call of an `ai.prompt` step with a schema. */
const STRUCTURED_OUTPUT_TOOL = 'extract_structured_response';

interface ToolParameters {
  function: { name: string; parameters?: unknown };
}

/** The top-level properties of a tool's schema, read from the request that forces the call. */
const toolSchemaProperties = (body: { tools?: ToolParameters[] }, toolName: string): string[] => {
  const parameters = body.tools?.find(({ function: { name } }) => name === toolName)?.function
    .parameters;
  const properties =
    typeof parameters === 'object' && parameters !== null && 'properties' in parameters
      ? parameters.properties
      : undefined;
  return typeof properties === 'object' && properties !== null
    ? Object.keys(properties as Record<string, unknown>)
    : [];
};

/** The arguments of the classification call: the output under the one key the tool's schema has. */
const classificationArgs = (
  body: Parameters<ForcedToolArgsPicker>[1],
  reply: (request: string) => Record<string, unknown>
): Record<string, unknown> => {
  const keys = toolSchemaProperties(body, STRUCTURED_OUTPUT_TOOL);
  if (keys.length !== 1) {
    throw new Error(
      `Expected ${STRUCTURED_OUTPUT_TOOL} to take one top-level property, got ${JSON.stringify(keys)}`
    );
  }
  return { [keys[0]]: reply(requestText(body)) };
};

/** The chain of the worker's first sweep, and the scripted model that answered it. */
interface TriageRun {
  trace: ChainTrace;
  model: ScriptedModel;
}

/**
 * Enables the worker and follows its first sweep and every run it started. With `decideAt`,
 * the wait stops once the incident's proposal is up (the review is parked at its gate), the
 * hook decides it, and the chain is followed again until every run ended — all before the
 * worker is disabled, so the close runs while the worker that asked for it is still enabled.
 */
const runTriage = async (
  setup: Setup,
  reply: (request: string) => Record<string, unknown>,
  decideAt: ((proposals: IncidentProposal[]) => Promise<void>) | undefined,
  incidentId: string
): Promise<TriageRun> => {
  const { space, proxy, log } = setup;
  const model = startScriptedModel({
    proxy,
    log,
    pickStructuredAnswer: () => undefined,
    // The classification is an `ai.prompt` step with a schema: a forced tool call, not text.
    pickForcedToolArgs: (toolName, body) =>
      toolName === STRUCTURED_OUTPUT_TOOL ? classificationArgs(body, reply) : undefined,
  });
  const followed = await withWorker(
    {
      ...space,
      workerId: WORKER_ID,
      timeoutMs: FIRST_EXECUTION_LIMIT_MS,
    },
    async (worker) => {
      const chain = { ...space, rootExecutionId: worker.executionId };
      if (!decideAt) {
        return followChain({ ...chain, timeoutMs: CHAIN_TIMEOUT_MS });
      }
      // Stop once the proposal is up: the review is parked at its gate until it is decided.
      const parked = await poll(
        `a proposal of ${incidentId} to park the review`,
        async () => {
          const current = await readChain(chain);
          const proposals = current ? await readIncidentProposals(setup, incidentId) : [];
          // The batch starts the review after it tagged every alert of the proposal; before that,
          // a search can see some of the tags only.
          const tagged = current !== undefined && runsOf(current, J1_WORKFLOWS.review).length > 0;
          return tagged && proposals.length > 0 ? { current, proposals } : undefined;
        },
        { timeoutMs: CHAIN_TIMEOUT_MS }
      );
      await decideAt(parked.proposals);
      return followChain({ ...chain, timeoutMs: DECISION_TIMEOUT_MS });
    }
  );
  // The worker installs its workflow per space, so the root run is named `<worker>-<space>`;
  // the journey expects the worker's own id.
  const trace = {
    ...followed,
    nodes: followed.nodes.map((node) =>
      node.executionId === followed.rootExecutionId ? { ...node, workflowId: WORKER_ID } : node
    ),
  };
  return { trace, model };
};

/** The proposals the incident's alerts carry, i.e. the `az:proposal:<id>` tags they were left with. */
const readIncidentProposals = async (
  setup: Setup,
  incidentId: string
): Promise<IncidentProposal[]> =>
  proposalsFor({ esClient: setup.esClient, spaceId: setup.space.spaceId, incidentId });

/** Every workflow of the trace with the statuses of its runs, for the assertion messages. */
const statusesOf = (trace: ChainTrace): Record<string, string[]> =>
  Object.fromEntries(
    [...new Set(trace.nodes.map(({ workflowId }) => workflowId))].map((workflowId) => [
      workflowId,
      runsOf(trace, workflowId).map(({ status }) => status),
    ])
  );

const assertOpenTagged = (states: readonly AlertState[], tag: string): void => {
  for (const { status, tags } of states) {
    expect(status).toBe('open');
    expect(tags).toContain(tag);
  }
};

/**
 * Stops the model, then checks that every model call of the chain got a scripted answer. The
 * unmatched count is read first: stopping clears the proxy's request list.
 */
const stopModel = (model: ScriptedModel): void => {
  const unmatched = model.unmatchedRequestCount();
  model.stop();
  expect(model.unansweredToolCalls).toStrictEqual([]);
  expect(unmatched).toBe(0);
};

apiTest.describe(
  'Journey J1 - Alert triage to close',
  { tag: [...getPlaywrightTagsFor('stateful', 'classic', 'local')] },
  () => {
    let adminHeaders: Record<string, string>;
    let proxy: LlmProxy | undefined;

    apiTest.beforeAll(async ({ samlAuth, log }) => {
      const { cookieHeader } = await samlAuth.asInteractiveUser('admin');
      adminHeaders = withHuntHeaders(cookieHeader);
      proxy = await createLlmProxy(log);
    });

    apiTest.afterAll(() => {
      proxy?.close();
    });

    const newSetup =
      (prefix: string) =>
      async (
        {
          apiClient,
          apiServices,
          log,
        }: {
          apiClient: ApiClientFixture;
          apiServices: { spaces: Spaces };
          log: ToolingLog;
        },
        esClient: EsClient
      ): Promise<Setup> => {
        if (!proxy) {
          throw new Error('The LLM proxy did not start');
        }
        return {
          space: { apiClient, headers: adminHeaders, spaceId: `${prefix}-${Date.now()}` },
          esClient,
          spaces: apiServices.spaces,
          proxy,
          log,
        };
      };

    apiTest(
      'closes the false positives on approval and leaves the true positives open',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const setup = await newSetup('scout-j1-close')({ apiClient, apiServices, log }, esClient);
        const { space } = setup;
        const milestones: Record<string, string> = {};

        try {
          await setupSpace(setup);
          const seeded = await seedIncident({
            esClient,
            spaceId: space.spaceId,
            alerts: j1AlertDocuments(space.spaceId, newRuleId()),
            labels: { outcome: 'fp-and-tp' },
          });
          // The seeding keeps the document order: the false positives come first.
          const alertIds = seeded.alertIds;
          const [fpIds, tpIds] = [alertIds.slice(0, 2), alertIds.slice(2)];
          expect(alertIds).toHaveLength(J1_ALERT_COUNT);
          milestones.seeded = new Date().toISOString();

          // The review parks at its proposal gate; the spec approves it there, as an analyst would.
          let approved: IncidentProposal | undefined;
          const { trace: finalTrace, model } = await runTriage(
            setup,
            classificationReply,
            async (proposals) => {
              const [proposal] = proposals;
              expect(proposal.alertIds.sort()).toStrictEqual([...fpIds].sort());
              await decide({ ...space, proposalId: proposal.proposalId, action: 'approve' });
              approved = proposal;
              milestones.decided = new Date().toISOString();
            },
            seeded.incidentId
          );
          milestones.chain_settled = new Date().toISOString();
          stopModel(model);
          expect(approved).toBeDefined();

          const journey = assertJourney(finalTrace, {
            reached: [
              J1_WORKFLOWS.triage,
              J1_WORKFLOWS.batch,
              J1_WORKFLOWS.analysis,
              J1_WORKFLOWS.review,
              J1_WORKFLOWS.proposal,
              J1_WORKFLOWS.resolve,
              J1_WORKFLOWS.closeFp,
            ],
          });
          expect(journey.problems, JSON.stringify(statusesOf(finalTrace))).toStrictEqual([]);
          expect(descendantsOfRoot(finalTrace).length).toBeGreaterThan(1);
          // The approval runs the close action from the resolve run, and both complete.
          const closeRuns = runsOf(finalTrace, J1_WORKFLOWS.closeFp);
          expect(closeRuns).toHaveLength(1);
          expect(closeRuns[0].status).toBe('completed');
          const closeParent = finalTrace.nodes.find(
            ({ executionId }) => executionId === closeRuns[0].parentExecutionId
          );
          expect(closeParent?.workflowId).toBe(J1_WORKFLOWS.resolve);
          for (const { status } of runsOf(finalTrace, J1_WORKFLOWS.resolve)) {
            expect(status).toBe('completed');
          }

          const states = await readAlertStates({
            esClient,
            spaceId: space.spaceId,
            ids: alertIds,
          });
          for (const { status, reason } of states.slice(0, 2)) {
            expect(status).toBe('closed');
            expect(reason).toBe('false_positive');
          }
          assertOpenTagged(states.slice(2), 'az:true_positive');
          expect(tpIds).toHaveLength(2);
          expect(
            await proposalsFor({ esClient, spaceId: space.spaceId, incidentId: seeded.incidentId })
          ).toHaveLength(1);

          const { record, file, completeness } = await writeCompleteRunRecord(
            space,
            finalTrace,
            journey,
            {
              dir: RUN_RECORD_DIR,
              journey: 'j1_triage',
              scenarioId: 'fp_approved_closed',
              incidentId: seeded.incidentId,
              gitSha: process.env.BUILDKITE_COMMIT ?? 'local',
              modelPins: { model: 'scripted', feature: MODEL_FEATURES[0] },
              milestones,
              quality: {
                workflow_statuses: statusesOf(finalTrace),
                fp_alerts_closed: fpIds.length,
                tp_alerts_open: tpIds.length,
              },
            }
          );
          expect(completeness).toMatchObject({ missing: [], not_listed: [] });
          const written = JSON.parse(await readFile(file, 'utf8'));
          expect(written.run_id).toBe(record.run_id);
        } finally {
          await cleanupSpace(setup);
        }
      }
    );

    apiTest(
      'negative - a benign rule with only true positives raises no proposal and runs no review',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const setup = await newSetup('scout-j1-benign')({ apiClient, apiServices, log }, esClient);
        const { space } = setup;

        try {
          await setupSpace(setup);
          const seeded = await seedIncident({
            esClient,
            spaceId: space.spaceId,
            // Every alert a true positive: nothing to propose.
            alerts: j1AlertDocuments(space.spaceId, newRuleId()).map((document) => ({
              ...document,
              user: { name: 'j1-unknown' },
              'process.executable': '/tmp/unknown-binary',
            })),
            labels: { outcome: 'benign' },
          });
          const alertIds = seeded.alertIds;

          const { trace, model } = await runTriage(
            setup,
            classificationReply,
            undefined,
            seeded.incidentId
          );
          stopModel(model);
          const journey = assertJourney(trace, {
            reached: [J1_WORKFLOWS.triage, J1_WORKFLOWS.batch, J1_WORKFLOWS.analysis],
            skipped: [J1_WORKFLOWS.review, J1_WORKFLOWS.proposal, J1_WORKFLOWS.closeFp],
          });
          expect(journey.problems, JSON.stringify(statusesOf(trace))).toStrictEqual([]);
          expect(
            await proposalsFor({ esClient, spaceId: space.spaceId, incidentId: seeded.incidentId })
          ).toStrictEqual([]);
          assertOpenTagged(
            await readAlertStates({ esClient, spaceId: space.spaceId, ids: alertIds }),
            'az:true_positive'
          );
          const { file, completeness } = await writeCompleteRunRecord(space, trace, journey, {
            dir: RUN_RECORD_DIR,
            journey: 'j1_triage',
            scenarioId: 'benign_no_proposal',
            incidentId: seeded.incidentId,
            gitSha: process.env.BUILDKITE_COMMIT ?? 'local',
            modelPins: { model: 'scripted', feature: MODEL_FEATURES[0] },
            milestones: {},
          });
          expect(completeness).toMatchObject({ missing: [], not_listed: [] });
          expect(JSON.parse(await readFile(file, 'utf8')).scenario_id).toBe('benign_no_proposal');
        } finally {
          await cleanupSpace(setup);
        }
      }
    );

    apiTest(
      'negative - a dismissed proposal runs no close action and leaves the alerts open',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const setup = await newSetup('scout-j1-dismiss')({ apiClient, apiServices, log }, esClient);
        const { space } = setup;

        try {
          await setupSpace(setup);
          const seeded = await seedIncident({
            esClient,
            spaceId: space.spaceId,
            alerts: j1AlertDocuments(space.spaceId, newRuleId()),
            labels: { outcome: 'fp-dismissed' },
          });
          const alertIds = seeded.alertIds;

          // The review parks at its proposal gate; the spec dismisses it there.
          let dismissed = false;
          const { trace: finalTrace, model } = await runTriage(
            setup,
            classificationReply,
            async ([proposal]) => {
              await decide({ ...space, proposalId: proposal.proposalId, action: 'dismiss' });
              dismissed = true;
            },
            seeded.incidentId
          );
          stopModel(model);
          expect(dismissed).toBe(true);

          const journey = assertJourney(finalTrace, {
            reached: [
              J1_WORKFLOWS.triage,
              J1_WORKFLOWS.batch,
              J1_WORKFLOWS.analysis,
              J1_WORKFLOWS.review,
              J1_WORKFLOWS.proposal,
            ],
            skipped: [J1_WORKFLOWS.closeFp],
          });
          expect(journey.problems, JSON.stringify(statusesOf(finalTrace))).toStrictEqual([]);

          const states = await readAlertStates({
            esClient,
            spaceId: space.spaceId,
            ids: alertIds,
          });
          assertOpenTagged(states.slice(0, 2), 'az:inconclusive');
          assertOpenTagged(states.slice(2), 'az:true_positive');
          const { file, completeness } = await writeCompleteRunRecord(space, finalTrace, journey, {
            dir: RUN_RECORD_DIR,
            journey: 'j1_triage',
            scenarioId: 'fp_proposal_dismissed',
            incidentId: seeded.incidentId,
            gitSha: process.env.BUILDKITE_COMMIT ?? 'local',
            modelPins: { model: 'scripted', feature: MODEL_FEATURES[0] },
            milestones: {},
          });
          expect(completeness).toMatchObject({ missing: [], not_listed: [] });
          expect(JSON.parse(await readFile(file, 'utf8')).scenario_id).toBe(
            'fp_proposal_dismissed'
          );
        } finally {
          await cleanupSpace(setup);
        }
      }
    );

    apiTest(
      'negative - invalid model output is closed out with no proposal and marks the alerts failed',
      async ({ apiClient, apiServices, esClient, log }) => {
        apiTest.setTimeout(TEST_TIMEOUT_MS);
        const setup = await newSetup('scout-j1-invalid')({ apiClient, apiServices, log }, esClient);
        const { space } = setup;

        try {
          await setupSpace(setup);
          const seeded = await seedIncident({
            esClient,
            spaceId: space.spaceId,
            alerts: j1AlertDocuments(space.spaceId, newRuleId()),
            labels: { outcome: 'invalid-model-output' },
          });
          const alertIds = seeded.alertIds;

          // A verdict no schema accepts: the analysis retries its prompt, then returns no verdicts.
          // The shipped batch does not fail on that: it marks every alert `az:triage_failed` to
          // keep it out of later sweeps, and completes (floor_alert_triage_batch.yaml, step
          // `release_unverdicted_claims`). A failed batch run is reserved for a load error or a
          // missing analysis workflow, which a scripted reply cannot cause.
          const { trace, model } = await runTriage(
            setup,
            () => ({ not_verdicts: 'I cannot classify these alerts.' }),
            undefined,
            seeded.incidentId
          );
          stopModel(model);
          // Any failed prompt ends in the same tags, so prove the invalid reply was delivered.
          expect(model.answeredToolCalls).toContain(STRUCTURED_OUTPUT_TOOL);
          const journey = assertJourney(trace, {
            reached: [J1_WORKFLOWS.triage, J1_WORKFLOWS.batch, J1_WORKFLOWS.analysis],
            skipped: [J1_WORKFLOWS.review, J1_WORKFLOWS.proposal, J1_WORKFLOWS.closeFp],
          });
          expect(journey.problems, JSON.stringify(statusesOf(trace))).toStrictEqual([]);
          // Fail-closed: no alert is left claimed or verdict-less, nothing is proposed.
          assertOpenTagged(
            await readAlertStates({ esClient, spaceId: space.spaceId, ids: alertIds }),
            'az:triage_failed'
          );
          expect(
            await proposalsFor({ esClient, spaceId: space.spaceId, incidentId: seeded.incidentId })
          ).toStrictEqual([]);
          const { file, completeness } = await writeCompleteRunRecord(space, trace, journey, {
            dir: RUN_RECORD_DIR,
            journey: 'j1_triage',
            scenarioId: 'invalid_model_output_failed_closed',
            incidentId: seeded.incidentId,
            gitSha: process.env.BUILDKITE_COMMIT ?? 'local',
            modelPins: { model: 'scripted', feature: MODEL_FEATURES[0] },
            milestones: {},
          });
          expect(completeness).toMatchObject({ missing: [], not_listed: [] });
          expect(JSON.parse(await readFile(file, 'utf8')).scenario_id).toBe(
            'invalid_model_output_failed_closed'
          );
        } finally {
          await cleanupSpace(setup);
        }
      }
    );
  }
);
