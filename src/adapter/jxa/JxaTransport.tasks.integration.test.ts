/**
 * Integration tests for `JxaTransport` — task domain methods.
 *
 * These tests require a running OmniFocus instance and are gated behind the
 * `OMNIFOCUS_INTEGRATION=1` environment variable. They exercise real JXA
 * calls via `osascript` rather than a mocked spawner.
 *
 * Run with:
 *   OMNIFOCUS_INTEGRATION=1 pnpm test:integration
 *
 * @see src/adapter/jxa/JxaTransport.tasks.test.ts — unit tests (no OF required)
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProjectId, TagId, TaskId } from "../../domain/ids.js";
import { JxaTransport } from "./JxaTransport.js";

const INTEGRATION = process.env.OMNIFOCUS_INTEGRATION === "1";

describe.skipIf(!INTEGRATION)("JxaTransport — task integration", () => {
  const t = new JxaTransport();
  let createdTaskId: TaskId;

  beforeAll(async () => {
    createdTaskId = await t.createTask({ name: "__mcp_test_task__" });
  });

  afterAll(async () => {
    if (createdTaskId) {
      await t.deleteTask(createdTaskId).catch(() => {
        /* already deleted */
      });
    }
  });

  it("createTask returns a valid ID", () => {
    expect(typeof createdTaskId).toBe("string");
    expect(createdTaskId.length).toBeGreaterThan(0);
  });

  it("getTask returns the created task", async () => {
    const task = await t.getTask(createdTaskId);
    expect(task.id).toBe(createdTaskId);
    expect(task.name).toBe("__mcp_test_task__");
    expect(task.completed).toBe(false);
  });

  it("listTasks includes the created task", async () => {
    const tasks = await t.listTasks({});
    const found = tasks.find((task) => task.id === createdTaskId);
    expect(found).toBeDefined();
    expect(found?.name).toBe("__mcp_test_task__");
  });

  it("getTasksMany returns the created task by id", async () => {
    const results = await t.getTasksMany([createdTaskId]);
    expect(results).toHaveLength(1);
    expect(results[0]?.id).toBe(createdTaskId);
  });

  it("updateTask renames the task", async () => {
    await t.updateTask(createdTaskId, { name: "__mcp_test_task_renamed__" });
    const task = await t.getTask(createdTaskId);
    expect(task.name).toBe("__mcp_test_task_renamed__");
  });

  it("updateTask sets flagged", async () => {
    await t.updateTask(createdTaskId, { flagged: true });
    const task = await t.getTask(createdTaskId);
    expect(task.flagged).toBe(true);
  });

  it("dropTask marks task as dropped", async () => {
    await t.dropTask(createdTaskId);
    const task = await t.getTask(createdTaskId);
    expect(task.dropped).toBe(true);
  });

  it("undropTask restores task from dropped", async () => {
    await t.undropTask(createdTaskId);
    const task = await t.getTask(createdTaskId);
    expect(task.dropped).toBe(false);
  });

  it("completeTask marks task completed", async () => {
    await t.completeTask(createdTaskId);
    const task = await t.getTask(createdTaskId);
    expect(task.completed).toBe(true);
  });

  it("uncompleteTask marks task incomplete", async () => {
    await t.uncompleteTask(createdTaskId);
    const task = await t.getTask(createdTaskId);
    expect(task.completed).toBe(false);
  });

  it("moveTask moves the task into a target project", async () => {
    // Create a short-lived target project, move the task into it, then clean up.
    let targetProjectId: ProjectId | undefined;
    try {
      targetProjectId = await t.createProject({ name: "__mcp_test_move_target__" });
      await t.moveTask(createdTaskId, { projectId: targetProjectId });
      const task = await t.getTask(createdTaskId);
      expect(task.projectId).toBe(targetProjectId);
    } finally {
      if (targetProjectId !== undefined) {
        await t.deleteProject(targetProjectId).catch(() => {
          /* best-effort cleanup */
        });
      }
    }
  });

  it("deleteTask removes the task", async () => {
    await t.deleteTask(createdTaskId);
    const tasks = await t.listTasks({});
    const found = tasks.find((task) => task.id === createdTaskId);
    expect(found).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Tag-mutation regression — #716
//
// OmniFocus 4.x JXA's task.addTag(tag) / task.removeTag(tag) silently no-op
// on existing tasks resolved by id — the call returns without error but no
// row is written to the underlying SQLite TaskToTag join table. The fix
// (#716) routes the tag-set replacement through OmniJS via
// ofApp.evaluateJavascript inside the JXA script. This suite guards against
// regression by verifying that updateTask / batchUpdateTasks actually
// persist tagIds against a real OmniFocus instance.
//
// Isolated lifecycle (own task + own tags) so we don't depend on shared
// state from the suite above.
// ---------------------------------------------------------------------------

describe.skipIf(!INTEGRATION)("JxaTransport — task tag persistence (#716)", () => {
  const t = new JxaTransport();
  // Initialised in beforeAll; never undefined in test bodies. Using definite-
  // assignment-by-cast keeps the inner tests free of `!` non-null assertions.
  let taskId = "" as TaskId;
  let tagAId = "" as TagId;
  let tagBId = "" as TagId;

  beforeAll(async () => {
    taskId = await t.createTask({ name: "__mcp_test_task_716__" });
    tagAId = await t.createTag({ name: "__mcp_test_tag_a_716__" });
    tagBId = await t.createTag({ name: "__mcp_test_tag_b_716__" });
  });

  afterAll(async () => {
    if (taskId)
      await t.deleteTask(taskId).catch(() => {
        /* best-effort cleanup */
      });
    if (tagAId)
      await t.deleteTag(tagAId).catch(() => {
        /* best-effort cleanup */
      });
    if (tagBId)
      await t.deleteTag(tagBId).catch(() => {
        /* best-effort cleanup */
      });
  });

  it("updateTask persists tagIds: add to empty task", async () => {
    await t.updateTask(taskId, { tagIds: [tagAId] });
    const task = await t.getTask(taskId);
    expect(task.tagIds).toContain(tagAId);
  });

  it("updateTask persists tagIds: replacement swaps A for B", async () => {
    await t.updateTask(taskId, { tagIds: [tagBId] });
    const task = await t.getTask(taskId);
    expect(task.tagIds).toContain(tagBId);
    expect(task.tagIds).not.toContain(tagAId);
  });

  it("updateTask persists tagIds: empty array clears all tags", async () => {
    await t.updateTask(taskId, { tagIds: [] });
    const task = await t.getTask(taskId);
    expect(task.tagIds).toEqual([]);
  });

  it("batchUpdateTasks persists tagIds", async () => {
    await t.batchUpdateTasks([{ id: taskId, patch: { tagIds: [tagAId, tagBId] } }]);
    const task = await t.getTask(taskId);
    expect(task.tagIds).toContain(tagAId);
    expect(task.tagIds).toContain(tagBId);
  });
});

// ---------------------------------------------------------------------------
// Availability against live OmniFocus — #1133
//
// buildTask once called task.available(), which OF 4's JXA doesn't have; the
// throw was swallowed and every task read available: false. That bug only
// showed up live, so this suite reads real tasks: a plain inbox task, one
// deferred into the future, and a sequential action group (OF reports the
// group blocked: true while it has open children, but it is actionable
// through its first child). Own lifecycle; the `mcp-fixture:` prefix lets
// clean-integration-db.js sweep any leftovers from an interrupted run.
// ---------------------------------------------------------------------------

describe.skipIf(!INTEGRATION)("JxaTransport — task availability (#1133)", () => {
  const t = new JxaTransport();
  const PREFIX = "mcp-fixture:availability ";
  let leafId = "" as TaskId;
  let deferredId = "" as TaskId;
  let groupId = "" as TaskId;
  let firstChildId = "" as TaskId;
  let secondChildId = "" as TaskId;

  beforeAll(async () => {
    const nextWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    leafId = await t.createTask({ name: `${PREFIX}leaf` });
    deferredId = await t.createTask({ name: `${PREFIX}deferred`, deferDate: nextWeek });
    groupId = await t.createTask({ name: `${PREFIX}group`, sequential: true });
    firstChildId = await t.createTask({ name: `${PREFIX}first child`, parentId: groupId });
    secondChildId = await t.createTask({ name: `${PREFIX}second child`, parentId: groupId });
  });

  afterAll(async () => {
    // Deleting the group deletes its children.
    for (const id of [leafId, deferredId, groupId]) {
      if (id)
        await t.deleteTask(id).catch(() => {
          /* best-effort cleanup */
        });
    }
  });

  it("reads an actionable leaf task as available", async () => {
    const task = await t.getTask(leafId);
    expect(task.available).toBe(true);
    expect(task.availabilityUnknown).toBeUndefined();
  });

  it("reads a task deferred into the future as unavailable", async () => {
    const task = await t.getTask(deferredId);
    expect(task.available).toBe(false);
    expect(task.availabilityUnknown).toBeUndefined();
  });

  it("reads a sequential group and only its first child as available", async () => {
    const [group, first, second] = await t.getTasksMany([groupId, firstChildId, secondChildId]);
    expect(group?.available).toBe(true);
    expect(first?.available).toBe(true);
    expect(second?.available).toBe(false);
    expect(second?.blocked).toBe(true);
  });
});
