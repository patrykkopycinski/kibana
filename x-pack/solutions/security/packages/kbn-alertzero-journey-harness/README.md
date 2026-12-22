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
every run in the trace descends from the root.
