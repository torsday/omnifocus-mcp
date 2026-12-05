/**
 * Live availability check for the JXA transport — #1133.
 *
 * buildTask once called task.available(), which OmniFocus 4's JXA doesn't
 * have; the throw was swallowed and every task read available: false. That
 * bug only showed up against a real database, so this suite reads real
 * tasks: a plain inbox task, one deferred into the future, and a sequential
 * action group (OF reports the group blocked: true while it has open
 * children, but it is actionable through its first child).
 *
 * Lives under tests/integration/ because that is what CI's self-hosted
 * runner executes (`pnpm test:integration`). Own lifecycle; the
 * `mcp-fixture:` prefix lets scripts/clean-integration-db.js sweep any
 * leftovers from an interrupted run.
 *
 * Gated on `OMNIFOCUS_INTEGRATION=1`.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JxaTransport } from "../../src/adapter/jxa/JxaTransport.js";
import type { TaskId } from "../../src/domain/ids.js";

const INTEGRATION = process.env.OMNIFOCUS_INTEGRATION === "1";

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
