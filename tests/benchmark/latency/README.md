# Latency benchmark suite (#941)

A measurement-only suite that records the **wall-clock latency** an MCP
client would observe per call when running canonical workflows
against a real OmniFocus database. Sister to
[`tests/benchmark/token-cost/`](../token-cost/README.md): same workflows,
same baseline-and-drift discipline, different metric.

This is the perf scorecard for [#882](https://github.com/torsday/omnifocus-mcp/issues/882)-class
structural changes (e.g. persistent `osascript` REPL) — a PR that
claims "40% lower call latency" lands a measurable diff against this
baseline, or the claim has no proof.

## What it measures

Workflows execute through the **real** transport chain
(`JxaTransport` + `OmniJsTransport` routed by `TransportRouter`). Each
workflow runs in its own Node worker process so the first call to
each script genuinely pays the spawn-dominated cold cost — running
multiple workflows in one process would warm the runtime after the
first and bias every subsequent cold reading downward.

Per workflow, per script (e.g. `task_list`, `project_create`):

| Field | What it captures |
| --- | --- |
| `count` | Total invocations of this script in the workflow run. |
| `p50Ms` / `p95Ms` / `maxMs` | Wall-clock percentiles across **all** calls (cold + warm). |
| `coldP95Ms` | The first call to this script in the worker's process (spawn-dominated). |
| `warmP95Ms` | p95 of every call **after** the first. `null` when the script ran exactly once. |
| `spawnPctOfTotal` | `sum(spawnFloorMs * count) / sum(durationMs)` — how much of the workflow's wall time the calibrated osascript spawn floor explains. |

Wall-clock comes from `performance.now()` deltas in
`src/logging/transportCall.ts`; the spawn floor comes from the #939
calibration that already runs at boot.

## Fixture workflows

Reused **verbatim** from token-cost (the workflows are transport-
agnostic; only the harness differs):

- `inbox-triage`
- `weekly-review`
- `project-planning`
- `end-of-day-review`

`large-pagination` is intentionally excluded — it asserts exact page-
count invariants against its own 120-task seed that would either fail
or pollute the user's OF database when driven through real JXA.

## Side effects — read this before running

Unlike token-cost (hermetic `InMemoryAdapter`), the latency bench
drives **real** OmniFocus, and in CI that is the live database on the
self-hosted `macos-omnifocus` runner (the one the integration suite
uses). The token-cost workflows were written for an in-memory database,
so the bench runs them behind a fixture guard
([`fixtureGuard.ts`](./fixtureGuard.ts)) at the adapter seam. It is an
allowlist and fails closed:

- reads pass through, but only the nine the workflows make, each mapped to
  a JXA script reviewed (and scanned by the test) for writes and UI
  changes. `evaluatePerspectiveRules` (creates a custom perspective and
  switches the window) and `evaluateCustomPerspective` (switches the
  window) are refused;
- creates (tasks, projects, tags, folders) are named with the
  `mcp-fixture:bench ` prefix, which `scripts/clean-integration-db.js`
  (`pnpm of:clean`) sweeps, and the guard records every ID they return;
- an update, complete, drop, move, delete, review, date or alarm call is
  refused, by throwing before the adapter call, unless its target and
  every object it references (project, parent, folder, tags) were recorded.
  So `weekly-review` only marks the bench's own projects reviewed. A rename
  in a patch keeps the prefix. `reorderTask`, whose position nests its
  references, is refused outright;
- every other call (settings, sync, undo, perspectives, attachments,
  windows, plugins, and any method added later) is refused;
- fixtures stay out of the owner's Flagged and Forecast views: the guard
  drops `flagged: true` and moves any due date to 2099-12-31. The write
  takes the same script path, only the value differs. The shared workflows
  keep their values, because token-cost measures bytes in memory.

The transport calls it lets through are unchanged, so the timings are the
real ones. [`fixtureGuard.test.ts`](./fixtureGuard.test.ts) runs every
registered workflow through the guard against an in-memory database seeded
with a "real" unflagged inbox task, a project due for review (in a folder,
with a task), and a tag. It fails if any of them changes, if a fixture lacks
the prefix or is flagged or due before 2099, or if a write to a non-fixture
object gets through. **CI runs that test first**, in the bench job itself,
and stops before any step that talks to OmniFocus if it fails.

The harness does not delete what it creates. CI sweeps before and after
every run, pass or fail (unless the guard check failed, in which case
nothing touched OmniFocus); after a local run, run `pnpm of:clean`.

CI raises the transport timeouts for the bench to 2 minutes
(`OMNIFOCUS_JXA_TIMEOUT_MS`, `OMNIFOCUS_OMNIJS_TIMEOUT_MS`): on the
runner's live database some calls exceed the server's 30s / 45s
defaults, and the bench is there to measure them, not to time them out.
A call over the server default is itself a finding worth an issue.

When a workflow errors, `pnpm bench:latency` still prints the timings of
the workflows that finished, lists the failures, writes no snapshot,
and exits `1`.

Workflows still read the whole database (`task_list` on the inbox,
`task_search`, `forecast_get`, the `flagged` perspective), so timings
depend on how much the runner's database holds.

## Running

```bash
# Drive each workflow through real JXA, compare against the checked-in baseline.
pnpm bench:latency

# Re-baseline (writes __snapshots__/baseline.json).
pnpm bench:latency --update

# Also write this run's snapshot somewhere (CI uploads it as an artifact).
pnpm bench:latency --snapshot-out /tmp/latency-snapshot.json

# Via vitest, gated on OMNIFOCUS_LATENCY_BENCH=1.
pnpm test:bench:latency
```

`pnpm bench:latency` exits `0` when the baseline holds, `2` on drift, and
`1` when the bench crashed or a workflow errored. CI keeps the three
apart: drift is advisory, a crash fails the job.

Workers run as `node --import tsx --import ./registerScriptLoader.ts
worker.ts`. The second preload makes `src/scripts/**/*.js` imports
evaluate to the script source string, as the tsup bundle and vitest do;
without it every worker dies on its first `JxaTransport` import (#1143).

The vitest entry is gated on `OMNIFOCUS_LATENCY_BENCH=1` so it stays
out of the default `pnpm test` matrix. Total wall-time is several
minutes per workflow at current `JxaTransport` cost; once #882 lands,
expect a measurable drop in `coldP95Ms`.

## Drift policy

Baseline at [`__snapshots__/baseline.json`](./__snapshots__/baseline.json)
is the contract. Each run rebuilds the rollup and compares.

- **Drift `< 15%`** in any tracked field → passes silently. Wider band
  than token-cost's 5% because wall-clock measurements on the
  `mac-local` runner are noisier than byte counts.
- **Drift `≥ 15%`** in either direction → fails the run, prints the
  diff. Symmetric thresholds catch both regressions and improvements
  that forgot to re-baseline.

`coldP95Ms` is intentionally **not** gated. Single-iteration cold runs
are too noisy to assert on; revisit once the multi-iteration follow-up
lands.

### How optimization PRs use this suite

A PR under #882 should:

1. Implement the optimization.
2. Run `pnpm bench:latency` locally on a `mac-local`-equivalent box.
3. Run `pnpm bench:latency --update` to rewrite the baseline.
4. Include the baseline diff in the PR — the JSON change is the
   documentation that the optimization landed.
5. Confirm a ≥30% drop in at least one workflow's `coldP95Ms` (per
   #882's structural claim) without regressing other workflows by ≥15%.

A PR that should **not** affect latency but trips drift is a real
regression and must be investigated before merge.

## CI promotion path

The benchmark runs as a **non-required** check at
[`.github/workflows/latency-bench.yml`](../../../.github/workflows/latency-bench.yml).
A crash fails the job (red), drift does not (🟡 in the job summary).

It stays non-required for now (decided in #1143) because:

1. **No baseline has held yet.** The bench crashed on every run from
   #941 until #1143, so the baseline has never been checked against a
   week of real runs.
2. **The paths filter.** The workflow runs only when `src/**`, the bench
   or the lockfile changes. A required check that never reports blocks
   every other PR, the trap `meta-lint.yml` documents for #703 and #709.
3. **One runner, shared.** `mac-local` is the maintainer's own Mac and
   also runs the integration suite. If it is offline, a required bench
   blocks every merge; the integration suite solved that with an
   always-reporting `integration-gate` on a hosted runner, and still
   soft-fails on PRs (#932).

Promote once:

1. The baseline has held for one week of unrelated PR traffic without
   spurious drift.
2. Re-baselining cadence under #882-class work stabilizes.
3. An always-reporting gate job exists, as for `integration-gate`, so the
   required check reports on every PR and when the runner is offline.

Promotion is then a branch-protection change by the repo owner (add the
gate's check name to the required contexts on `main`).

## Adding a new fixture

1. Add the workflow under `tests/benchmark/token-cost/workflows/<name>.ts`
   (transport-agnostic, so both harnesses can drive it).
2. Wire it into both `tests/benchmark/token-cost/run.test.ts` /
   `cli.ts` **and** `tests/benchmark/latency/workflows.ts`.
3. Run `pnpm bench:latency --update` to extend the latency baseline,
   and `pnpm bench:tokens --update` for the token baseline.
4. Document the new fixture in this README and in token-cost's.
