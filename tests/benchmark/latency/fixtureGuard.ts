/**
 * Fixture guard for the latency bench (#1143).
 *
 * The bench drives the real OmniFocus on the self-hosted runner, which is the
 * same live database the integration suite uses. That suite stays out of the
 * maintainer's data by naming everything it creates with the `mcp-fixture`
 * prefix, so `scripts/clean-integration-db.js` can sweep it afterwards. The
 * token-cost workflows the bench reuses were written for a hermetic
 * `InMemoryAdapter` and follow neither rule: left alone they would drop 20
 * tasks into the real inbox on every run, and `weekly-review` would mark every
 * real project that is due for review as reviewed.
 *
 * This wrapper closes both gaps at the adapter seam, below the tool handlers,
 * so every transport call is still the real one being timed:
 *
 * - every create (task, batch of tasks, project, tag, folder) gets the
 *   {@link BENCH_FIXTURE_PREFIX} name prefix, which the cleanup sweep matches;
 * - `listProjectsDueForReview` drops projects without the prefix after the
 *   real JXA call returns, so the workflow only marks its own projects
 *   reviewed.
 *
 * `fixtureGuard.test.ts` runs every registered workflow through this guard
 * against a seeded in-memory database and fails if any pre-existing object
 * changes or any new object lacks the prefix. Add a workflow, and that test
 * checks it too.
 */

import type { OmniFocusAdapter } from "../../../src/adapter/OmniFocusAdapter.js";

/**
 * Name prefix for everything the bench creates. Starts with `mcp-fixture`, the
 * base the cleanup sweep (`scripts/clean-integration-db.js`) deletes.
 */
export const BENCH_FIXTURE_PREFIX = "mcp-fixture:bench ";

function withPrefix<T extends { name: string }>(input: T, prefix: string): T {
  return input.name.startsWith(prefix) ? input : { ...input, name: `${prefix}${input.name}` };
}

/**
 * Wrap `adapter` so the bench only creates fixture-named objects and never
 * reviews a project it did not create. Every other method passes through.
 */
export function guardFixtureWrites(
  adapter: OmniFocusAdapter,
  prefix: string = BENCH_FIXTURE_PREFIX,
): OmniFocusAdapter {
  const overrides: Partial<OmniFocusAdapter> = {
    createTask: (input) => adapter.createTask(withPrefix(input, prefix)),
    batchCreateTasks: (inputs) =>
      adapter.batchCreateTasks(inputs.map((input) => withPrefix(input, prefix))),
    createProject: (input) => adapter.createProject(withPrefix(input, prefix)),
    createTag: (input) => adapter.createTag(withPrefix(input, prefix)),
    createFolder: (input) => adapter.createFolder(withPrefix(input, prefix)),
    listProjectsDueForReview: async () =>
      (await adapter.listProjectsDueForReview()).filter((p) => p.name.startsWith(prefix)),
  };
  return new Proxy(adapter, {
    get(target, prop, _receiver) {
      if (typeof prop === "string" && Object.hasOwn(overrides, prop)) {
        return overrides[prop as keyof OmniFocusAdapter];
      }
      // Bind to the real adapter so class-private state keeps working.
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
