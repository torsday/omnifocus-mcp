/**
 * Fixture-guard tests (#1143). Runs every latency workflow through
 * {@link guardFixtureWrites} against an in-memory database that already holds
 * "real" data, and proves the bench leaves that data alone. No OmniFocus, no
 * `osascript`. CI runs this file before the live bench job touches the
 * runner's OmniFocus, so a workflow change that would write to real data
 * stops the job first.
 */

import { describe, expect, test } from "vitest";
import { InMemoryAdapter } from "../../../src/adapter/inMemory/InMemoryAdapter.js";
import type { OmniFocusAdapter } from "../../../src/adapter/OmniFocusAdapter.js";
import type { FolderId, ProjectId, TagId, TaskId } from "../../../src/domain/ids.js";
import { createBenchServices } from "./context.js";
import {
  BENCH_FIXTURE_PREFIX,
  CREATES,
  FAR_FUTURE_DUE,
  FixtureGuardRefusal,
  guardFixtureWrites,
  READS,
  WRITES,
} from "./fixtureGuard.js";
import { lookupWorkflow, WORKFLOWS } from "./workflows.js";

interface RealData {
  inboxTaskId: TaskId;
  projectId: ProjectId;
  projectTaskId: TaskId;
  tagId: TagId;
  folderId: FolderId;
}

/** Objects that stand in for the maintainer's own data, written unguarded. */
async function seedRealData(adapter: OmniFocusAdapter): Promise<RealData> {
  const folderId = await adapter.createFolder({ name: "Work" });
  // nextReviewDate stays null, so the project is due for review right now.
  const projectId = await adapter.createProject({ name: "Renew passport", folderId });
  const projectTaskId = await adapter.createTask({ name: "Book photo appointment", projectId });
  // Unflagged and undated, so any flag or date the bench adds would show.
  const inboxTaskId = await adapter.createTask({ name: "Call the dentist" });
  const tagId = await adapter.createTag({ name: "errands" });
  return { inboxTaskId, projectId, projectTaskId, tagId, folderId };
}

async function snapshotAll(adapter: OmniFocusAdapter) {
  return {
    tasks: await adapter.listTasks({}),
    projects: await adapter.listProjects(),
    tags: await adapter.listTags(),
    folders: await adapter.listFolders(),
  };
}

describe("guardFixtureWrites — every workflow", () => {
  test.each(WORKFLOWS.map(([name]) => name))(
    "%s touches only its own objects, and keeps them unflagged and undated-soon",
    async (workflow) => {
      const inner = new InMemoryAdapter();
      const real = await seedRealData(inner);
      const before = await snapshotAll(inner);
      const realIds = new Set<string>(Object.values(real));

      const run = lookupWorkflow(workflow);
      expect(run).toBeDefined();
      await run?.(createBenchServices(guardFixtureWrites(inner)));

      const after = await snapshotAll(inner);

      // Every pre-existing object is unchanged.
      for (const key of ["tasks", "projects", "tags", "folders"] as const) {
        for (const obj of before[key]) {
          const now = (after[key] as Array<{ id: string }>).find((o) => o.id === obj.id);
          expect(now, `${key} ${obj.id}`).toEqual(obj);
        }
      }

      const createdTasks = after.tasks.filter((t) => !realIds.has(t.id));
      const created = [...createdTasks, ...after.projects, ...after.tags, ...after.folders].filter(
        (o) => !realIds.has(o.id),
      );
      expect(created.length).toBeGreaterThan(0);
      for (const obj of created) {
        expect(obj.name.startsWith(BENCH_FIXTURE_PREFIX), obj.name).toBe(true);
      }
      // Out of the owner's Flagged and Forecast views.
      for (const t of createdTasks) {
        expect(t.flagged, t.name).toBe(false);
        if (t.dueDate !== null) expect(t.dueDate.startsWith("2099-"), t.name).toBe(true);
      }
    },
  );

  test("control: without the guard, weekly-review reviews a real project", async () => {
    // Proves the guard is load-bearing, not decorative.
    const inner = new InMemoryAdapter();
    const real = await seedRealData(inner);
    await lookupWorkflow("weekly-review")?.(createBenchServices(inner));
    const project = await inner.getProject(real.projectId);
    expect(project.lastReviewDate).not.toBeNull();
  });
});

describe("guardFixtureWrites — refuses writes to anything it did not create", () => {
  /** A guarded adapter over seeded real data, plus one fixture of each kind. */
  async function setup() {
    const inner = new InMemoryAdapter();
    const real = await seedRealData(inner);
    const guarded = guardFixtureWrites(inner);
    const fixtureProject = await guarded.createProject({ name: "p" });
    const fixtureTask = await guarded.createTask({ name: "t", projectId: fixtureProject });
    const fixtureTag = await guarded.createTag({ name: "g" });
    const fixtureFolder = await guarded.createFolder({ name: "f" });
    const before = await snapshotAll(inner);
    return { inner, real, guarded, before, fixtureProject, fixtureTask, fixtureTag, fixtureFolder };
  }

  test.each<[string, (g: OmniFocusAdapter, r: RealData) => unknown]>([
    ["updateTask on a real inbox task", (g, r) => g.updateTask(r.inboxTaskId, { flagged: true })],
    ["completeTask on a real task", (g, r) => g.completeTask(r.projectTaskId)],
    ["deleteTask on a real task", (g, r) => g.deleteTask(r.inboxTaskId)],
    [
      "batchUpdateTasks on a real task",
      (g, r) => g.batchUpdateTasks([{ id: r.inboxTaskId, patch: { name: "x" } }]),
    ],
    ["batchCompleteTasks on a real task", (g, r) => g.batchCompleteTasks([{ id: r.inboxTaskId }])],
    ["markProjectReviewed on a real project", (g, r) => g.markProjectReviewed(r.projectId)],
    [
      "setProjectNextReviewDate on a real project",
      (g, r) => g.setProjectNextReviewDate(r.projectId, "2030-01-01T00:00:00.000Z"),
    ],
    ["dropProject on a real project", (g, r) => g.dropProject(r.projectId)],
    ["updateTag on a real tag", (g, r) => g.updateTag(r.tagId, { name: "x" })],
    ["deleteFolder on a real folder", (g, r) => g.deleteFolder(r.folderId)],
    [
      "createTask inside a real project",
      (g, r) => g.createTask({ name: "x", projectId: r.projectId }),
    ],
    [
      "createProject inside a real folder",
      (g, r) => g.createProject({ name: "x", folderId: r.folderId }),
    ],
    ["createTask carrying a real tag", (g, r) => g.createTask({ name: "x", tagIds: [r.tagId] })],
  ])("%s", async (_label, call) => {
    const { inner, real, guarded, before } = await setup();
    await expect(async () => call(guarded, real)).rejects.toBeInstanceOf(FixtureGuardRefusal);
    expect(await snapshotAll(inner)).toEqual(before);
  });

  test("a fixture write that references a real object is refused", async () => {
    const { inner, real, guarded, before, fixtureTask } = await setup();
    await expect(async () =>
      guarded.batchUpdateTasks([{ id: fixtureTask, patch: { tagIds: [real.tagId] } }]),
    ).rejects.toBeInstanceOf(FixtureGuardRefusal);
    await expect(async () =>
      guarded.moveTask(fixtureTask, { projectId: real.projectId }),
    ).rejects.toBeInstanceOf(FixtureGuardRefusal);
    expect(await snapshotAll(inner)).toEqual(before);
  });

  test("a call outside the allowlist is refused outright", async () => {
    const { guarded, fixtureTag } = await setup();
    await expect(async () => guarded.setForecastTagWithName(fixtureTag)).rejects.toBeInstanceOf(
      FixtureGuardRefusal,
    );
    await expect(async () => guarded.syncTrigger()).rejects.toBeInstanceOf(FixtureGuardRefusal);
    await expect(async () => guarded.undoLastMutation()).rejects.toBeInstanceOf(
      FixtureGuardRefusal,
    );
  });

  test("writes to fixtures go through, with flags dropped and due dates moved out", async () => {
    const { inner, guarded, fixtureTask, fixtureTag, fixtureProject, fixtureFolder } =
      await setup();
    await guarded.updateTask(fixtureTask, {
      flagged: true,
      dueDate: "2026-01-01T12:00:00.000Z",
      tagIds: [fixtureTag],
    });
    const t = await inner.getTask(fixtureTask);
    expect(t.flagged).toBe(false);
    expect(t.dueDate?.startsWith("2099-")).toBe(true);
    expect(t.tagIds).toEqual([fixtureTag]);
    await guarded.moveProject(fixtureProject, { folderId: fixtureFolder });
    expect((await inner.getProject(fixtureProject)).folderId).toBe(fixtureFolder);
    await guarded.deleteTask(fixtureTask);
  });

  test("batch-created tasks are recorded as fixtures", async () => {
    const { guarded } = await setup();
    const outcome = await guarded.batchCreateTasks([{ name: "a" }, { name: "b" }]);
    const ids = outcome.succeeded.map((s) => s.value);
    await expect(guarded.batchCompleteTasks(ids.map((id) => ({ id })))).resolves.toBeDefined();
  });

  test("review listing only returns the bench's own projects", async () => {
    const { guarded, fixtureProject } = await setup();
    const due = await guarded.listProjectsDueForReview();
    expect(due.map((p) => p.id)).toEqual([fixtureProject]);
  });

  test("an already-prefixed name is not prefixed twice", async () => {
    const inner = new InMemoryAdapter();
    const id = await guardFixtureWrites(inner).createTag({ name: `${BENCH_FIXTURE_PREFIX}x` });
    expect((await inner.getTag(id)).name).toBe(`${BENCH_FIXTURE_PREFIX}x`);
  });

  test("the categories don't overlap", () => {
    for (const m of CREATES) expect(READS.has(m) || WRITES.has(m), m).toBe(false);
    for (const m of WRITES) expect(READS.has(m), m).toBe(false);
  });

  test("the prefix is the exact one the cleanup sweep deletes, and the far-future due is far", () => {
    // scripts/clean-integration-db.js: FIXTURE_PREFIX = "mcp-fixture:".
    expect(BENCH_FIXTURE_PREFIX.startsWith("mcp-fixture:")).toBe(true);
    expect(new Date(FAR_FUTURE_DUE).getUTCFullYear()).toBeGreaterThanOrEqual(2099);
  });
});
