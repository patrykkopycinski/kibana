# @kbn/alertzero-journey-harness

Helpers for AlertZero journey tests: seed an incident tagged `az:incident:<id>`, start a system
worker through the worker route, follow the workflow chain it runs, read its proposals, decide,
assert the journey and write a run record. The model behind a worker is either real or scripted
through the LLM proxy (`scriptedReview`).

- `seedIncident` writes alerts with the tag and returns the incident id.
- `withWorker` creates the worker's service account, enables the worker and returns its first
  execution, then disables the worker and deletes the account in `finally`. `startWorker` does the
  same without the account or the teardown.
- `followChain` walks the runs below the first execution until they end.
- `assertJourney` checks which workflows ran; `writeRunRecord` stores the trace and the verdict.

## Worker start probe

`startWorker` sends `{ enabled: true, settings: { serviceAccountId, autonomy, scheduleInterval } }`.
`WORKER_SCHEDULE` says whether each worker's settings declaration takes `scheduleInterval`; the
others run on a fixed schedule or reject the field.

| Worker id | `scheduleInterval` accepted | PATCH to first execution | Prerequisites seeded |
|---|---|---|---|
| `system-security-floor-alert-triage` | yes | not measured | none |
| `system-security-floor-attack-discovery` | yes | not measured | none |
| `system-security-forensics-endpoint-analysis` | no (fixed `every: "1m"`) | not measured | none |
| `system-security-hunt-continuous-threat-hunt` | no (read-only setting) | not measured | `setupHuntPrerequisites` |
| `system-security-detection-rule-tuning` | yes | not measured | none |
| `system-security-detection-rule-coverage` | yes | not measured | none |

The columns are filled by `test/scout_alertzero/api/tests/journeys/worker_schedule.spec.ts` when run
against a local stateful cluster; it writes one JSON file per worker to `$TMPDIR/az-journey-probe/`.
