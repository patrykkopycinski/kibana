# @kbn/evals-suite-alertzero-journeys

The AlertZero journeys of `@kbn/alertzero-journey-harness`, run on a real model (level L4). The
Scout specs under `security_solution/test/scout_alertzero` run the same journeys on a scripted
model for free; this suite costs money on every run and is not triggered by any PR.

## Run one journey against one connector

```sh
node scripts/evals start --suite alertzero-journeys --model <connector-id> --judge <connector-id> --grep J1
```

The connector must be an inference endpoint (for example an EIS connector): each journey runs in a
new space, and a stack connector is not visible there. `evals start` boots the stack with the
`alertzero_real_llm` config set. The suite calls no judge; the flag is what the CLI requires.
`evals start` enables EIS (Cloud Connected Mode) on that stack only for connector ids that start
with `eis-`.

## Run record

One JSON file per run, `<journey>-<run_id>.json`, in `$ALERTZERO_JOURNEY_RUN_RECORD_DIR`
(default `<os tmpdir>/az-journeys`). The test log prints the path. It is written before the
assertions, so a failed run has one too. Each segment's cost is its tokens at the
EIS list price of the model in `@kbn/eis-model-pricing`; `quality.pricing` has the prices and the
price table version. It is `unattributed`, never 0, for a model the table does not list, for a
model call without usage, and for a segment whose input is above the long-context boundary.

The workflow engine's usage has no cache-write tokens, so cache writes in a workflow segment are
priced as plain input. Cache writes cost more, so such a cost can be too low.

`system-security-hunt-execute` calls the model from a Kibana route. Its tokens come from the
`.kibana-inference-token-usage` rows of the run (feature `alertzero_hunt_sweep`, the run's space,
from the seed on), which the `alertzero_real_llm` config set turns on; `quality.hunt_usage` says
how many rows there were. It stays `unattributed` with no rows, with a row of another model, or
with more than one hunt run in the trace, since a row names no run.

## Seed

J1 seeds `src/l4_seed.ts`: the J1 alerts with command line and args, code signature, parent
process, file hash and host OS on all four. Two are a signed backup job started by the task
scheduler, two an unsigned binary in a temp folder dumping LSASS memory. No value names the
answer. The scripted J1 spec keeps its own data.

## Asserted and recorded

Asserted (the test fails):

- no run failed,
- when the verdicts and the floor can be read, at least one alert was a `false_positive` at or
  above the confidence floor. When none was, the message lists every verdict and its confidence,
- every workflow of the journey ran and at least one run of it completed, and every run ended,
- a close action was started by the proposal resolve run.

Recorded under `quality`, never asserted on their own: the workflow statuses, the proposals and
their alerts, how many false positives were closed and true positives left open, and:

- `verdicts`: per seeded alert the expected label and the model's `classification`,
  `confidence_score` and `rationale`, or `verdict: "missing"`; `"unreadable"` when no analysis run
  had a readable output,
- `confidence_floor`: the input the batch run was started with, or `"unreadable"`,
- `verdict_read_errors`: the executions that could not be read,
- `close_half`: `not_exercised` (nothing to close), `broken` (there was a candidate, or it could
  not be told, and one of the review, proposal, resolve and close workflows has no completed run)
  or `exercised`.

A `not_exercised` run fails, and does not count as coverage of those four workflows.
