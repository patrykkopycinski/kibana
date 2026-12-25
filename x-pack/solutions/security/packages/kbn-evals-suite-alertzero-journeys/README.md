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
assertions, so a failed run has one too. Cost is `unattributed` for every model call, because the
suite sets no price table.

## Asserted and recorded

Asserted (the test fails):

- every workflow of the journey ran and at least one run of it completed,
- no run failed, and every run ended,
- a close action was started by the proposal resolve run.

Recorded under `quality`, never asserted: the workflow statuses, the proposals and their alerts,
and how many false positives were closed and true positives left open.

J1 reaches the review and the close only if the model proposes a closure. When it does not, the
test fails on the workflows that did not run, and `quality.alert_states` shows what the model
decided.
