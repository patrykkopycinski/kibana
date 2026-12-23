# @kbn/alertzero-journey-harness

Helpers for AlertZero journey tests: seed an incident tagged `az:incident:<id>`, start a system
worker through the worker route, follow the workflow chain it runs, read its proposals, decide,
assert the journey and write a run record. The model behind a worker is either real or scripted
through the LLM proxy (`scriptedReview`).

- `seedIncident` writes alerts with the tag and returns the incident id. In a space where no rule
  has run yet, it first creates the space's alerts index from the security alerts template.
- `withWorker` creates the worker's service account, enables the worker and returns its first
  execution, then disables the worker and deletes the account in `finally`. `startWorker` does the
  same without the account or the teardown.
- `followChain` walks the runs below the first execution until they end, through `workflow.execute`
  and `workflow.executeAsync` alike (see "Async children" below).
- `assertJourney` checks which workflows ran; `writeRunRecord` stores the trace and the verdict.

## Async children

`GET /api/workflows/executions/{id}/children` lists only the children a run started with
`workflow.execute` (`get_child_workflow_executions.ts` keeps `isExecuteSyncStepType` steps), so
alone it misses what every journey root fans out with: `workflow.executeAsync` (`start_batch` in
`floor_alert_triage.yaml`, and the attack-discovery, forensics and batch dispatchers).

`readChain` therefore reads each run's children from two routes:

| Route | Gives | Why this one |
|---|---|---|
| `GET /api/workflows/executions/{id}/children` | the `workflow.execute` children, with their status | the only route that names them |
| `GET /api/workflows/executions/{id}/steps` | the run's step metadata, input and output excluded | one read per run; filters `stepType: workflow.executeAsync` |
| `GET /api/workflows/executions/{id}/step/{stepExecutionId}` | that async step with its output, whose `executionId` is the child | the child id is written to the step's **output** by the async strategy, not to its `state`, and the list route strips output |

Not chosen: `GET /api/workflows/executions/{id}?includeOutput=true` hydrates the output of every
step of the run (it also fetches the whole run's output) to find a handful of small objects; a
lineage search of executions (`/api/workflows/workflow/executions` with KQL on
`context.executionChain`) is unverified against the field mapping and depends on how the chain
was recorded for older runs.

Each `ChainNode` below the root carries `invocation: 'sync' | 'async'` and `parentExecutionId`.

`withWorker` waits before it tears down: once `run` returns, `waitForChainToSettle` polls the
chain of the first execution until every run is terminal, and only then disables the worker and
deletes the service account, so an async child is never cut short.

- After `run` returned: at most `CHAIN_SETTLE_TIMEOUT_MS` (90 s; `settleTimeoutMs` overrides, `0`
  skips). The default is lower than the 15 minutes a forensics child can take on purpose: the
  journey specs set a 240 s Playwright timeout, and the first run alone can take up to two minutes
  to start, so a longer wait would be killed by Playwright before the disable and the delete ran,
  leaving the worker enabled. A spec whose children need more passes `settleTimeoutMs` and raises
  its own test timeout to match, rather than every spec deriving one.
- After `run` threw: at most `FAILED_RUN_SETTLE_TIMEOUT_MS` (20 s, or `settleTimeoutMs` if lower).
  The test has already failed and its deadline is near, so the teardown must not wait it out.

On a timeout it reports the runs still open through `log` (stderr by default) and tears down
anyway. A child that answers 404 on `CHILD_NOT_FOUND_POLLS` (3) consecutive polls was purged: the
wait ends at once with a log line naming it (the first 404s are waited out, as a child that was
just started is not readable yet). When the first execution itself reads 404 (its space is gone),
there is nothing to wait for.

`/steps` is read page by page (`page`, `size` 1000) until the steps read reach `total`; a page
that adds no step before that fails the read instead of looping.

## Worker start probe

`startWorker` sends `{ enabled: true, settings: { serviceAccountId, autonomy, scheduleInterval } }`.
`WORKER_SCHEDULE` says whether each worker's settings declaration takes `scheduleInterval`; the
others run on a fixed schedule or reject the field.

A worker refuses to enable while the space has no model, so each probe first pins one.
`pinModelToConnector` creates a `.gen-ai` connector whose URL resolves nowhere and pins the space's
AlertZero parent inference feature to it; a worker that runs no model step never calls it.

| Worker id | `scheduleInterval` accepted | PATCH to first execution (s) | Prerequisites seeded by the probe | Model pinned by |
|---|---|---|---|---|
| `system-security-floor-alert-triage` | yes | 2.7-5.1 | space with AlertZero enabled, model connector | `pinModelToConnector` |
| `system-security-floor-attack-discovery` | yes | 2.1-5.8 | space with AlertZero enabled, model connector | `pinModelToConnector` |
| `system-security-forensics-endpoint-analysis` | no (fixed `every: "1m"`) | 3.5-6.3 | space with AlertZero enabled, model connector | `pinModelToConnector` |
| `system-security-hunt-continuous-threat-hunt` | no (read-only setting) | 6.9-7.4 | `setupHuntPrerequisites` (account, connector) | `setupHuntPrerequisites` |
| `system-security-detection-rule-tuning` | yes | 4.3-5.1 | space with AlertZero enabled, model connector | `pinModelToConnector` |
| `system-security-detection-rule-coverage` | yes | 3.2-3.4 | space with AlertZero enabled, model connector | `pinModelToConnector` |

The seconds column is the range over two runs of the probe on one m1max Scout stateful/classic
stack (Dec 19 2026 at `ddebab36157f`: 2691 / 5810 / 6323 / 6888 / 5068 / 3152 ms, and Dec 22 2026
at `889f134b721f`: 5085 / 2068 / 3501 / 7396 / 4316 / 3406 ms, rows in table order). The probe
seeds no incident: a worker starts on an empty space, and the first run is the schedule's.

The workflow routes under `/api/workflows/...` are public and registered at `2023-10-31` only: a
request that carries the internal `elastic-api-version: 1` is refused with `Invalid version`. The
harness sends `PUBLIC_API_HEADERS` on them and `INTERNAL_V1_HEADERS` on the AlertZero worker
routes, whichever headers the spec passes in.

The columns are filled by `test/scout_alertzero/api/tests/journeys/worker_schedule.spec.ts` when run
against a local stateful cluster; it writes one JSON file per worker to `$TMPDIR/az-journey-probe/`.
`test/scout_alertzero/api/tests/journeys/harness_smoke.spec.ts` asserts the teardown of `withWorker`
from outside it: the worker is disabled, the service account it was enabled with reads 404, and
every run in the trace descends from the root; when the first run started async children, each is
in the trace and terminal before the teardown.
