/**
 * CLI entry — `pnpm bench:latency` (#941).
 *
 * Runs every workflow (each in its own worker process), prints a
 * markdown table per workflow plus an overall summary, then either
 * compares against the checked-in baseline (default) or rewrites it
 * (`--update`).
 *
 * Exit codes are distinct so CI can tell a measurement from a crash (#1143):
 *
 * - `0` — every workflow ran, no drift ≥ `DRIFT_FAIL_PCT`;
 * - `1` — the bench crashed or a workflow errored: no trustworthy timings;
 * - `2` — every workflow ran and drift ≥ `DRIFT_FAIL_PCT` was found.
 *
 * `--snapshot-out <path>` also writes this run's snapshot to `<path>`, so a
 * CI run can be downloaded and committed as the baseline.
 *
 * **Requires** OmniFocus to be running locally — the workers spawn
 * `osascript` against the user's database. See the suite's README for
 * the cleanup caveat.
 */

import { writeFileSync } from "node:fs";
import { runAllWorkflows } from "./runBench.js";
import {
  buildSnapshot,
  DRIFT_FAIL_PCT,
  diffSnapshots,
  formatDrift,
  readSnapshot,
  SNAPSHOT_PATH,
  writeSnapshot,
} from "./snapshot.js";
import type { WorkflowLatency } from "./types.js";

/** The bench crashed or a workflow errored — no trustworthy timings. */
const EXIT_CRASH = 1;
/** Every workflow ran, and at least one tracked field drifted. */
const EXIT_DRIFT = 2;

/** Value of `--name <value>`, or undefined when the flag is absent. */
function flagValue(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(name);
  if (idx < 0) return undefined;
  const value = argv[idx + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${name} needs a value`);
  }
  return value;
}

function pad(label: string, w: number): string {
  return label.length >= w ? label : `${label}${" ".repeat(w - label.length)}`;
}

function fmtMs(n: number): string {
  if (n < 10) return n.toFixed(1);
  return n.toFixed(0);
}

function printWorkflow(wf: WorkflowLatency): void {
  // biome-ignore lint/suspicious/noConsole: intentional CLI output
  console.log(`\n# ${wf.workflow}`);
  // biome-ignore lint/suspicious/noConsole: intentional CLI output
  console.log(
    `  calls: ${wf.callCount}  total: ${fmtMs(wf.totalDurationMs)} ms  ` +
      `spawn share: ${wf.spawnPctOfTotal.toFixed(1)}%`,
  );
  // biome-ignore lint/suspicious/noConsole: intentional CLI output
  console.log(
    `  | ${pad("script", 26)} | ${pad("count", 5)} | ${pad("p50", 7)} | ${pad("p95", 7)} | ${pad("max", 7)} | ${pad("cold p95", 9)} | ${pad("warm p95", 9)} |`,
  );
  // biome-ignore lint/suspicious/noConsole: intentional CLI output
  console.log(
    `  | ${"-".repeat(26)} | ${"-".repeat(5)} | ${"-".repeat(7)} | ${"-".repeat(7)} | ${"-".repeat(7)} | ${"-".repeat(9)} | ${"-".repeat(9)} |`,
  );
  for (const script of Object.keys(wf.byScript).sort()) {
    const s = wf.byScript[script]!;
    // biome-ignore lint/suspicious/noConsole: intentional CLI output
    console.log(
      `  | ${pad(script, 26)} | ${pad(String(s.count), 5)} | ` +
        `${pad(`${fmtMs(s.p50Ms)} ms`, 7)} | ` +
        `${pad(`${fmtMs(s.p95Ms)} ms`, 7)} | ` +
        `${pad(`${fmtMs(s.maxMs)} ms`, 7)} | ` +
        `${pad(`${fmtMs(s.coldP95Ms)} ms`, 9)} | ` +
        `${pad(s.warmP95Ms === null ? "—" : `${fmtMs(s.warmP95Ms)} ms`, 9)} |`,
    );
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const update = argv.includes("--update");
  const snapshotOut = flagValue(argv, "--snapshot-out");

  const spawns = await runAllWorkflows();
  const results = spawns.map((s) => s.result);

  // A workflow that errored has no trustworthy rollup, but the ones that
  // finished do: print their timings, then fail loudly on the rest. No
  // snapshot or drift compare on a partial run.
  const failed = spawns.filter((s) => s.raw.error !== undefined);
  for (const s of spawns) {
    if (s.raw.error === undefined) printWorkflow(s.result);
  }
  if (failed.length > 0) {
    // biome-ignore lint/suspicious/noConsole: intentional CLI output
    console.error(
      `\nworker errors (${failed.length} of ${spawns.length} workflows; no snapshot written):`,
    );
    for (const f of failed) {
      // biome-ignore lint/suspicious/noConsole: intentional CLI output
      console.error(`  ${f.raw.workflow}: ${f.raw.error} (after ${f.raw.events.length} calls)`);
    }
    process.exit(EXIT_CRASH);
  }

  const current = buildSnapshot(results);
  if (snapshotOut !== undefined) {
    writeFileSync(snapshotOut, `${JSON.stringify(current, null, 2)}\n`, "utf8");
    // biome-ignore lint/suspicious/noConsole: intentional CLI output
    console.log(`\nthis run's snapshot: ${snapshotOut}`);
  }

  if (update) {
    writeSnapshot(current);
    // biome-ignore lint/suspicious/noConsole: intentional CLI output
    console.log(`\nbaseline updated: ${SNAPSHOT_PATH}`);
    return;
  }

  const baseline = readSnapshot();
  if (baseline === undefined) {
    // biome-ignore lint/suspicious/noConsole: intentional CLI output
    console.error(
      `\nno baseline snapshot at ${SNAPSHOT_PATH} — run \`pnpm bench:latency --update\` to create one`,
    );
    process.exit(EXIT_CRASH);
  }
  const drift = diffSnapshots(baseline, current);
  if (drift.length > 0) {
    // biome-ignore lint/suspicious/noConsole: intentional CLI output
    console.error(`\ndrift ≥ ${DRIFT_FAIL_PCT}%:\n${formatDrift(drift)}`);
    process.exit(EXIT_DRIFT);
  }
  // biome-ignore lint/suspicious/noConsole: intentional CLI output
  console.log(`\nno drift ≥ ${DRIFT_FAIL_PCT}% — baseline holds`);
}

main().catch((err) => {
  // biome-ignore lint/suspicious/noConsole: intentional CLI error
  console.error(err);
  process.exit(EXIT_CRASH);
});
