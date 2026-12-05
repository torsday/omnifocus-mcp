/**
 * Fixture-guard tests (#1143) — run every latency workflow through
 * {@link guardFixtureWrites} against an in-memory database that already holds
 * "real" data, and prove the bench leaves that data alone. No OmniFocus, no
 * `osascript`: this is the hermetic check that the CI bench, which drives the
 * live database on the self-hosted runner, only touches what the cleanup sweep
 * deletes.
 */

import { describe, expect, test } from "vitest";
import { InMemoryAdapter } from "../../../src/adapter/inMemory/InMemoryAdapter.js";
import type { OmniFocusAdapter } from "../../../src/adapter/OmniFocusAdapter.js";
import { createBenchServices } from "./context.js";
import { BENCH_FIXTURE_PREFIX, guardFixtureWrites } from "./fixtureGuard.js";
import { lookupWorkflow, WORKFLOWS } from "./workflows.js";

/** Seed objects that stand in for the maintainer's own data. */
async function seedRealData(adapter: OmniFocusAdapter) {
  // nextReviewDate stays null, so the project is due for review right now.
  const projectId = await adapter.createProject({ name: "Real project" });
  const inboxTaskId = await adapter.createTask({ name: "Real inbox task" });
  const tagId = await adapter.createTag({ name: "real-tag" });
  return { projectId, inboxTaskId, tagId };
}

async function snapshotAll(adapter: OmniFocusAdapter) {
  return {
    tasks: await adapter.listTasks({}),
    projects: await adapter.listProjects(),
    tags: await adapter.listTags(),
    folders: await adapter.listFolders(),
  };
}

describe("guardFixtureWrites", () => {
  test.each(WORKFLOWS.map(([name]) => name))(
    "%s creates only prefixed objects and leaves existing data untouched",
    async (workflow) => {
      const inner = new InMemoryAdapter();
      const real = await seedRealData(inner);
      const before = await snapshotAll(inner);
      const realIds = new Set<string>([real.projectId, real.inboxTaskId, real.tagId]);

      const run = lookupWorkflow(workflow);
      expect(run).toBeDefined();
      await run?.(createBenchServices(guardFixtureWrites(inner)));

      const after = await snapshotAll(inner);

      // Every pre-existing object is byte-for-byte unchanged.
      for (const key of ["tasks", "projects", "tags", "folders"] as const) {
        for (const obj of before[key]) {
          const now = (after[key] as Array<{ id: string }>).find((o) => o.id === obj.id);
          expect(now, `${key} ${obj.id}`).toEqual(obj);
        }
      }

      // Every new object carries the prefix the cleanup sweep matches.
      const created = [...after.tasks, ...after.projects, ...after.tags, ...after.folders].filter(
        (o) => !realIds.has(o.id),
      );
      expect(created.length).toBeGreaterThan(0);
      for (const obj of created) {
        expect(obj.name.startsWith(BENCH_FIXTURE_PREFIX), obj.name).toBe(true);
      }
    },
  );

  test("the prefix starts with the base the cleanup sweep deletes", () => {
    // scripts/clean-integration-db.js: FIXTURE_PREFIX_BASE = "mcp-fixture".
    expect(BENCH_FIXTURE_PREFIX.startsWith("mcp-fixture")).toBe(true);
  });

  test("control: without the guard, weekly-review reviews a real project", async () => {
    // Proves the guard is load-bearing, not decorative.
    const inner = new InMemoryAdapter();
    const real = await seedRealData(inner);
    await lookupWorkflow("weekly-review")?.(createBenchServices(inner));
    const project = await inner.getProject(real.projectId);
    expect(project.lastReviewDate).not.toBeNull();
  });

  test("an already-prefixed name is not prefixed twice", async () => {
    const inner = new InMemoryAdapter();
    const guarded = guardFixtureWrites(inner);
    const id = await guarded.createTag({ name: `${BENCH_FIXTURE_PREFIX}x` });
    expect((await inner.getTag(id)).name).toBe(`${BENCH_FIXTURE_PREFIX}x`);
  });

  test("batch creates are prefixed item by item", async () => {
    const inner = new InMemoryAdapter();
    const guarded = guardFixtureWrites(inner);
    await guarded.batchCreateTasks([{ name: "a" }, { name: "b" }]);
    const names = (await inner.listTasks({})).map((t) => t.name).sort();
    expect(names).toEqual([`${BENCH_FIXTURE_PREFIX}a`, `${BENCH_FIXTURE_PREFIX}b`]);
  });
});
