#!/usr/bin/env tsx
/**
 * verify-integration-tests-collected.ts — fail when an `*.integration.test.ts`
 * file sits where CI's integration run doesn't collect it (#1145).
 *
 * CI runs `pnpm test:integration`, which hands vitest a path filter
 * (`vitest run tests/integration`). A live test written anywhere else, such as
 * beside the code under `src/`, is skipped by its env gate in `pnpm test` and
 * never collected by `pnpm test:integration`, so it passes review while
 * testing nothing. #1141 hit this.
 *
 * The collector roots are read from the `test:integration` script in
 * package.json, so widening the collector there widens this check with it.
 *
 * Usage:
 *   tsx scripts/verify-integration-tests-collected.ts
 *
 * Exit code: 0 = every integration test file is collected, 1 = violations.
 * Wired into `pnpm lint`, so it runs in CI's required `build` job.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Directories never walked: dependencies, build output, VCS and tool caches. */
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "coverage", ".stryker-tmp", "reports"]);

const INTEGRATION_TEST_RE = /\.integration\.test\.[cm]?[jt]s$/;

/**
 * Path filters the `test:integration` script passes to `vitest run`: the
 * positional arguments after `vitest run` up to the next shell operator.
 * Flags (`--testTimeout=…`) are skipped.
 */
export function collectorRoots(testIntegrationScript: string): string[] {
  const match = /\bvitest\s+run\b(.*?)(?:&&|\|\||;|$)/.exec(testIntegrationScript);
  if (match === null) return [];
  return (match[1] ?? "")
    .trim()
    .split(/\s+/)
    .filter((arg) => arg !== "" && !arg.startsWith("-"))
    .map((arg) => arg.replace(/^\.\//, "").replace(/\/+$/, ""));
}

/**
 * Integration test files (repo-relative, forward slashes) that no collector
 * root covers. vitest treats a filter as a path prefix, so a root of
 * `tests/integration` covers everything beneath that directory.
 */
export function uncollectedIntegrationTests(
  files: readonly string[],
  roots: readonly string[],
): string[] {
  return files
    .filter((f) => INTEGRATION_TEST_RE.test(f))
    .filter((f) => !roots.some((root) => f === root || f.startsWith(`${root}/`)))
    .sort();
}

/** Every file under `dir`, repo-relative with forward slashes. */
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) out.push(...walk(join(dir, entry.name)));
    } else if (entry.isFile()) {
      out.push(relative(REPO_ROOT, join(dir, entry.name)).split("\\").join("/"));
    }
  }
  return out;
}

function main(): void {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const script = pkg.scripts?.["test:integration"];
  if (script === undefined) {
    process.stderr.write("verify-integration-tests-collected: no `test:integration` script\n");
    process.exit(1);
  }
  const roots = collectorRoots(script);
  if (roots.length === 0) {
    process.stderr.write(
      `verify-integration-tests-collected: cannot find vitest path filters in \`${script}\`\n`,
    );
    process.exit(1);
  }

  const offenders = uncollectedIntegrationTests(walk(REPO_ROOT), roots);
  if (offenders.length === 0) {
    process.stderr.write("verify-integration-tests-collected: ok\n");
    return;
  }
  process.stderr.write(
    `verify-integration-tests-collected: ${offenders.length} integration test file(s) that CI's \`pnpm test:integration\` (roots: ${roots.join(", ")}) never runs:\n`,
  );
  for (const f of offenders) process.stderr.write(`  ${f}\n`);
  process.stderr.write(
    "Move live tests under tests/integration/ (see CONTRIBUTING.md § Where tests go).\n",
  );
  process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
