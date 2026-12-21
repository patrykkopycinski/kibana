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
- `followChain` walks the runs below the first execution until they end.
- `assertJourney` checks which workflows ran; `writeRunRecord` stores the trace and the verdict.

## Worker start probe

`startWorker` sends `{ enabled: true, settings: { serviceAccountId, autonomy, scheduleInterval } }`.
`WORKER_SCHEDULE` says whether each worker's settings declaration takes `scheduleInterval`; the
others run on a fixed schedule or reject the field.

A worker refuses to enable while the space has no model, so each probe first pins one.
`pinModelToConnector` creates a `.gen-ai` connector whose URL resolves nowhere and pins the space's
AlertZero parent inference feature to it; a worker that runs no model step never calls it.

| Worker id | `scheduleInterval` accepted | PATCH to first execution | Model pinned by |
|---|---|---|---|
| `system-security-floor-alert-triage` | yes | not measured | `pinModelToConnector` |
| `system-security-floor-attack-discovery` | yes | not measured | `pinModelToConnector` |
| `system-security-forensics-endpoint-analysis` | no (fixed `every: "1m"`) | not measured | `pinModelToConnector` |
| `system-security-hunt-continuous-threat-hunt` | no (read-only setting) | not measured | `setupHuntPrerequisites` |
| `system-security-detection-rule-tuning` | yes | not measured | `pinModelToConnector` |
| `system-security-detection-rule-coverage` | yes | not measured | `pinModelToConnector` |

The workflow routes under `/api/workflows/...` are public and registered at `2023-10-31` only: a
request that carries the internal `elastic-api-version: 1` is refused with `Invalid version`. The
harness sends `PUBLIC_API_HEADERS` on them and `INTERNAL_V1_HEADERS` on the AlertZero worker
routes, whichever headers the spec passes in.

The columns are filled by `test/scout_alertzero/api/tests/journeys/worker_schedule.spec.ts` when run
against a local stateful cluster; it writes one JSON file per worker to `$TMPDIR/az-journey-probe/`.
