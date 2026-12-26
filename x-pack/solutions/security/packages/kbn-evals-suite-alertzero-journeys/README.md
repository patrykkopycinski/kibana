# @kbn/evals-suite-alertzero-journeys

The AlertZero journeys of `@kbn/alertzero-journey-harness`, run on a real model (level L4). The
Scout specs under `security_solution/test/scout_alertzero` run the same journeys on a scripted
model for free; this suite costs money on every run. No PR triggers it; it runs weekly on one model.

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
assertions, so a failed run has one too. A run that throws before that (the chain cannot be
followed, a proposal cannot be decided, a later read fails) still writes one from the last readable
trace: `quality.run_error` has the error, `quality.trace` is `last_readable` or `never_read`, the
verdict covers no workflow and the total cost is `unattributed`. A Playwright test timeout or a
killed process writes none. Each segment's cost is its tokens at the
EIS list price of the model in `@kbn/eis-model-pricing`; `quality.pricing` has the prices and the
price table version. It is `unattributed`, never 0, for a model the table does not list, for a
model call without usage, and for a segment whose input is above the long-context boundary.

Rows of the token usage log hold reasoning tokens apart from completion tokens; both are priced as
output.

The `investigation_summary` runs (J1, J2a, J2b) report no usage. A run whose steps show that
`summarize` never started costs 0 and its segment says why in `no_model_call`. Their rows (feature
`agentic_investigations_summary`, the run's space, from the seed on) name no run, so
`quality.summary_usage` holds the sum (rows, model runs, attributed, usage, cost), the runs that
started `summarize` are marked `shared_usage`, and `totals.shared_usage` includes the sum in the
total once. The total is `unattributed`, never 0, with fewer rows than completed model runs, no
rows for a run that started `summarize`, rows that no run accounts for, another model, a run that
reports its own usage, or an unreadable run, step list or log. Rows do not prove completeness: a
run that did not complete may have spent tokens that no row shows (`caveat`), and a late row
beyond one per completed run is not detected. A `summarize` step can also finish without a model call
(for example an investigation with no proposal). Its output is not read, so such a run counts as a
completed model run and can leave the total `unattributed`.

The workflow engine's usage has no cache-write tokens, so cache writes in a workflow segment are
priced as plain input. Cache writes cost more, so such a cost can be too low.

The batched generation's route schedules `system-attack-discovery-alert-retrieval`, `-generation`
and `-validate` runs that no child route lists. They are listed per workflow id and each gets a
segment under the batched generation run. All three cost 0: retrieval and validation have no model
step (`no_model_call`), and the generation run's tokens are counted on the batched generation run
(`counted_on`).

A scheduled worker ticks again while a journey runs, and no child route leads from the first tick
to the later ones. Each later tick of the root's workflow gets a segment too, with what it started.

Every record is compared with all runs of its space, read from
`GET /api/workflows/workflow/executions`, and `quality.completeness` holds the result. A run without
a segment, a segment the listing does not show or a failed read makes the total `unattributed`, and
a journey that did not already fail then fails. That route hides managed runs from a user without
the `readManagedExecution` privilege, which shows up as segments that are not listed.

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
- `summary_usage` and `summary_runs`: the cost and statuses of the `investigation_summary` runs,
  read when the trace has a review run (see above),
- `close_half`: `not_exercised` (nothing to close), `broken` (there was a candidate, or it could
  not be told, and one of the review, proposal, resolve and close workflows has no completed run)
  or `exercised`.

A `not_exercised` run fails, and does not count as coverage of those four workflows.

## J2a: Attack Discovery to handoff

```sh
node scripts/evals start --suite alertzero-journeys --model <connector-id> --judge <connector-id> --grep J2a
```

`evals/j2a_attack_discovery.spec.ts` prepares the space for generation (Attack Discovery workflows
and Context Engine on, anonymization fields installed), seeds, starts the attack-discovery worker,
approves each proposal as it appears and writes the run record before any assertion.

Seed (`src/j2a_seed.ts`): one intrusion on one host in four alerts (document macro, payload
download, LSASS dump, scheduled task), with the matching endpoint events in
`logs-endpoint.events.process-default` and `-network-default`, which the FP/TP analysis reads. No
value names the answer. The scripted J2a spec keeps its own data.

Asserted:

- no run failed,
- an Attack Discovery was persisted, no review judged one `false_positive`, at least one reached
  `true_positive`, and every verdict could be read,
- the worker, runner, generation, review and analysis workflows completed, and every run ended,
- a completed `action_handoff_to_forensics` run descends from a completed proposal gate run,
- the `investigation_summary` runs that were not cancelled completed.

Recorded under `quality`: `outcome`, `attack_count`, `attach` (`exercised`, `not_exercised` or
`unreadable`; not exercising it does not fail the run), `reviews` (parent workflow, start, verdict,
attack, summary and rationale of every review run), `attacks`, `proposals`, `seeded_alerts`,
`second_review_from_attach`, `proposals_approved`, `decision_errors`, `read_errors`, `summary_runs`
and `investigations`. An `outcome` of `failed` means the analysis did not run through, not that the
model judged the attack. Model text is cut at 2000 characters and marked `truncated`. No reply is
held back, so an attach that finds the Investigation closed may start a second review; every failure
of such a run says so first.

Generation calls the model from `security.attack-discovery.run`, which reports no usage. Its
tokens come from the token usage log like the hunt's (feature `alertzero_ad_generation`);
`quality.generation_usage` says how many rows were read and how many batches the run had. It stays
`unattributed`, never 0, and so does the record's total, with no rows, with fewer rows than batches,
with a row of another model, with more than one generation run in the trace, or when a read failed.
Rows are written without the caller waiting and a batch can make several calls, so a late row
beyond one per batch is not detected and the cost can then be too low.

## J2b: Forensics to containment

```sh
node scripts/evals start --suite alertzero-journeys --model <connector-id> --judge <connector-id> --grep J2b
```

`evals/j2b_forensics.spec.ts` seeds what Alert Triage hands over (an open Investigation, the Attack
Discovery alert it cites and a pending handoff indicator), starts the forensics worker and answers
each proposal: a containment proposal is approved, the re-offer of an action that failed is
dismissed, and the close proposal is approved. No agent is enrolled, so every approved defend action
fails. The run record is written before any assertion.

Seed (`src/j2b_seed.ts`): a script that downloads a program, which keeps reaching an external
address and dumps LSASS, on one host, and ordinary activity on a second one. No value names the
answer. The scripted J2b spec keeps its own data.

Asserted:

- the analysis verdict is `confirmed_incident` (`not_an_incident` and `unclear` fail as "containment
  was not exercised"),
- the worker, `run-endpoint-analysis`, proposal gate, close gate, create-proposal and close action
  completed, every run ended, and none failed, timed out or was cancelled except the defend actions,
- at least one containment proposal was made, every proposed action is in the catalog that
  `/internal/alertzero/actions` serves, each containment input names only the attacked host's agent
  id, kill and suspend select a seeded pid or entity id of that host, and nothing names the second,
- the model called `security.alertzero.actions.list`, when that can be read: from
  `.chat-agent-executions`, `events[].data.tool_id`. `unknown` is recorded and does not fail,
- the only failed runs are approved defend actions, and each failed for lack of an enrolled agent,
- the Investigation is closed, and the `investigation_summary` runs that were not cancelled
  completed.

Recorded under `quality`: `analysis` (verdict, rationale cut at 2000 characters, timeline event and
IoC counts), `proposals` (action, input, confidence, status, first offer or re-offer),
`defend_actions` (`ran`, `not_exercised`, or `incomplete` when the chain was not read to its end),
`actions_list_tool` (`called`, `not_called` or `unknown`), `investigation_status`,
`proposals_approved`, `proposals_dismissed`, `decision_errors`, `read_errors` and `summary_runs`. A
value that could not be read is `unreadable`.

Limits:

- Time: the chain is followed until 20 minutes after the test started, though the analysis step
  alone is allowed 30, so a slower run fails and is recorded. Worst case: 20 (setup and chain) + 1
  (an answer in flight) + 0.5 (settle) + 3.5 (summary runs) + 2 (later worker ticks) = 27 of the 30 minutes.
- No agent is enrolled: containment is proposed, approved and dispatched, never carried out.
- Memory dump is unreachable: its category is `investigate` and the workflow asks only for `respond`.
- Only a live run shows the model's verdict, which actions and inputs it picks, whether the actions
  list call is readable, whether the telemetry queries find the seed, and the cost and duration.

## J3: Continuous Threat Hunt

```sh
node scripts/evals start --suite alertzero-journeys --model <connector-id> --judge <connector-id> --grep J3
```

`evals/j3_hunt.spec.ts` seeds one report and its telemetry, starts the hunt worker, approves the
hunt's proposal (containment as in J2b) and writes the run record before any assertion.

Scenario `reported_behavior_present` (`src/j3_seed.ts`): a report that quotes three command lines of
one host (certutil download, encoded PowerShell, scheduled task) and an address; those events and
three benign ones of the same programs on a second host. The report carries the address as an
indicator, so Tier 1 matches without the model; that alone does not pass.

Pass rule:

- the `system-security-hunt-execute` output has `tier2_invoked: true` and at least one behavior whose
  query ran (`tier2_invoked` alone is also true when Tier 2 failed),
- at least one such query has `execution.hit` and names the seeded host in `affected_hosts`,
- a proposal of the hunt's Investigation was approved,
- the worker, find-or-create investigation, hunt, package report, proposal gate and create-proposal
  workflows completed, every run ended, and the only failed runs are approved defend actions that
  failed for lack of an enrolled agent,
- the space has no run without a segment, and the summary runs that were not cancelled completed.

A hunt status of `partial` or `retired_incomplete` is not checked. A `partial` hunt without a
confirmed hit, or one that did not finish, creates no proposal, so it still fails on the approval.
Recorded under
`quality`: `hunt` (status, headline, reason, `tier2Invoked`, coverage gaps and per behavior the
technique id, quote, query, row count, hit and hosts), the two host names, `hunt_usage`, the
decisions and the summary runs.

Turning the hunt worker on also installs the space's alert attribution workflow. Its runs are
recorded as runs with no model call. The threat intelligence ingest and enrich supply workflows run
in the default space, so their cost, model calls included, is outside the J3 record.

Not covered:

- Precision: a query that also matches the benign host, or matches everything, passes. Compare
  `hosts` and `rowCount` in the record.
- A query on the reported address alone passes: it is model-written and executed, but it finds no
  more than Tier 1 does.
- A correct query whose rows do not carry `host.name` fails, since no host can be read from them.
- Whether the technique id is the right one, the Investigation's text and attachments, a second
  scenario or a report about nothing present.
- Only a live run shows what the model extracts, whether its queries run, whether containment is
  offered, and the cost and duration.

## J4: Rule tuning from false positives

```bash
node scripts/evals start --suite alertzero-journeys --model <connector-id> --judge <connector-id> --grep J4
```

One scenario, `noisy_rule_tuned`, one repetition, default agent routing. The space has one
`process.name:*` query rule, 10 closed false positives from `nginx`, and the source events behind
them plus 2 `ncat` events the rule should keep alerting on. The Rule Tuning worker runs on
`assisted` autonomy and the test approves the first proposal. A later proposal is dismissed.

Passes when all of these hold:

- the diagnosis is readable and its change type is `query`, `exception`, `risk_score` or `schedule`,
- the worker, the sweep, the stale-proposal abort, the review, the proposal creation and gate, and
  the action of the change type all completed in the trace. `system-security-rule-preview` must have
  completed too for `query`, `exception` and `schedule`; the review never previews a `risk_score`
  change,
- the proposal is approved, its status is `succeeded`, and its action run is in the trace,
- the rule matches the proposal: the query; an exception item with the proposed name and entries;
  the risk score and severity; or the interval and lookback,
- for `query` and `exception`, a rule preview over the seeded events alerts on both `ncat` events
  and on no `nginx` event. The same preview before the change must see all 12, else the check was
  not exercised.

`manual` has no action to check: it records `exercised: "not_exercised"` and the test fails with
that word. `threshold` does not fit a query rule and fails too.

Recorded under `quality`: `change_type`, `exercised`, `diagnosis`, `proposal`, `backtest` (the
review's own counts, which tell no true positive from a false one; `not_applicable` for
`risk_score`), `process_control` and `process_after` (`not_applicable` for `risk_score` and
`schedule`).

Not covered:

- The review does run a preview for a `schedule` change on a query rule. The preview must complete,
  but its counts are not judged.
- A `risk_score` or `schedule` change passes when it is applied as proposed. Whether it was a
  sensible answer to the noise is not judged.
- A query that fits the seed only, such as `process.name:ncat`, passes.
- Dismissal, `manual` handling and ES|QL or threshold rules: see the scripted J4 spec.

## J5: Coverage gap to a new rule

```bash
node scripts/evals start --suite alertzero-journeys --model <connector-id> --judge <connector-id> --grep J5
```

One scenario, `uncovered_gap_new_rule`, one repetition, default agent routing. The space has one
pending coverage gap: the in-house tool `acmeledger` run with `--export-all`. No prebuilt rule can
know it, so "no coverage" is the correct answer. Three malicious and four benign process events are
behind it.

Before anything is seeded, J5 installs the latest `security_detection_engine` package through Fleet,
so the stack needs network access to the Elastic package registry (`epr.elastic.co`) or a configured
local one. No rule is installed. The setup fails when the space then has no installable prebuilt
rule, and `quality.prebuilt_catalogue` records the package version and that number. The check proves
only that a catalogue was there to search: not that the model searched it, or searched it well.

The finding text names the tool and its flags (`acmeledger`, `--export-all`, `--dest`), so J5 does
not measure rule-writing skill: the model can copy them into the query.

The package's sample rule `My First Rule` (`event.kind:event` over `logs-*`) matches any
event, these included; it is not treated as coverage. The Rule Coverage worker runs on `assisted` autonomy and the test approves the proposal
to create the rule. Any other proposal is dismissed.

Passes when all of these hold:

- the coverage check answers `no_coverage`. An answer that names a rule records
  `exercised: "not_exercised"`, and the test fails with that word and the rule name,
- the draft is an ES|QL rule with a name, a description, a query and an interval, and its preview
  ran to the end,
- the worker, the sweep, the stale-proposal abort, the review, the rule creation, the rule preview,
  the proposal creation and the create-rule action all completed in the trace,
- the proposal is approved, its status is `succeeded`, and its action run is in the trace,
- a rule of the space has the drafted query, and the gap is marked `processed`,
- the drafted query returns no row over no events. A query without `STATS` must return a row for
  each of the three malicious events on its own; the missed ids are named. A query with `STATS` must
  return a row over the three together.

Recorded under `quality`: `verdict`, `exercised`, `coverage_answer`, `draft`, `preview`,
`proposal`, `gap_status` and `match`. `match.benign` is recorded and not judged.

Not covered:

- An aggregating query that returns a row for only some of the malicious events passes.
- A correct threshold query that needs more than the three seeded events fails.
- A query that also matches benign events passes, down to one that matches every event.
- The preview's alert count is not judged, only that the preview ran.
- Dismissal, the enable and install routes, and invalid answers: see the scripted J5 spec.
