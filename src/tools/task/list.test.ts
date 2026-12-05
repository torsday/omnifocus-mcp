/**
 * Tests for the `task_list` tool — schema parsing + handler behaviour.
 *
 * The schema tests guard the public MCP surface (field names, types,
 * defaults) against accidental drift. The handler tests verify the envelope
 * shape and the meta/pagination wiring; the underlying filter logic lives
 * in `taskService.test.ts` and is not duplicated here.
 */

import { describe, expect, it, vi } from "vitest";
import { InMemoryAdapter } from "../../adapter/inMemory/InMemoryAdapter.js";
import { OmniFocusLruCache } from "../../cache/lruCache.js";
import type { ResponseMeta } from "../../envelope/index.js";
import { TaskService } from "../../services/taskService.js";
import { handleTaskList, TASK_LIST_DESCRIPTION, taskListInputSchema } from "./list.js";

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

function makeCtx() {
  let tick = 0;
  const adapter = new InMemoryAdapter({
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
  });
  const cache = new OmniFocusLruCache({ ttlMs: 30_000 });
  const taskService = new TaskService({ adapter, cache });
  const makeMeta = (partial: Partial<ResponseMeta> = {}): ResponseMeta => ({
    correlationId: "test-cid",
    durationMs: 1,
    cacheHit: false,
    transport: "memory",
    ofVersion: "test",
    ...partial,
  });
  return { ctx: { taskService, makeMeta }, adapter };
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

describe("task_list — input schema", () => {
  it("accepts an empty object (validation happens in the service)", () => {
    const parsed = taskListInputSchema.parse({});
    expect(parsed).toEqual({});
  });

  it("accepts the full filter surface specified in DESIGN §26", () => {
    const parsed = taskListInputSchema.parse({
      projectId: "proj_000001",
      tagIds: ["tag_000001"],
      flagged: true,
      available: true,
      completed: "exclude",
      dueBefore: "2026-05-01T00:00:00Z",
      dueAfter: "2026-04-01T00:00:00Z",
      deferredBefore: "2026-04-15T00:00:00Z",
      parentId: "task_000001",
      limit: 50,
      cursor: "opaque",
    });
    expect(parsed.projectId).toBe("proj_000001");
    expect(parsed.limit).toBe(50);
  });

  it("rejects limit > 1000", () => {
    expect(() => taskListInputSchema.parse({ limit: 2000 })).toThrow();
  });

  it("rejects limit < 1", () => {
    expect(() => taskListInputSchema.parse({ limit: 0 })).toThrow();
  });

  it("rejects an unknown completed value", () => {
    expect(() => taskListInputSchema.parse({ completed: "mostly" })).toThrow();
  });

  it("rejects a malformed id", () => {
    expect(() => taskListInputSchema.parse({ projectId: "??" })).toThrow();
  });

  it("accepts sortBy values", () => {
    for (const v of ["dueDate", "createdAt", "modifiedAt", "name"]) {
      const parsed = taskListInputSchema.parse({ limit: 10, sortBy: v });
      expect(parsed.sortBy).toBe(v);
    }
  });

  it("rejects an unknown sortBy value", () => {
    expect(() => taskListInputSchema.parse({ limit: 10, sortBy: "priority" })).toThrow();
  });

  it("accepts sortDirection asc and desc", () => {
    expect(taskListInputSchema.parse({ limit: 10, sortDirection: "asc" }).sortDirection).toBe(
      "asc",
    );
    expect(taskListInputSchema.parse({ limit: 10, sortDirection: "desc" }).sortDirection).toBe(
      "desc",
    );
  });

  it("rejects an unknown sortDirection value", () => {
    expect(() => taskListInputSchema.parse({ limit: 10, sortDirection: "random" })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Description contract
// ---------------------------------------------------------------------------

describe("task_list — description", () => {
  it("includes the use / do-not-use guidance agents rely on to disambiguate", () => {
    expect(TASK_LIST_DESCRIPTION).toMatch(/task_get/);
    expect(TASK_LIST_DESCRIPTION).toMatch(/pagination/);
    expect(TASK_LIST_DESCRIPTION).toMatch(/side effects/i);
  });
});

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

describe("handleTaskList — envelope", () => {
  it("wraps the service result in an ok() envelope with pagination", async () => {
    const { ctx, adapter } = makeCtx();
    for (let i = 0; i < 3; i++) await adapter.createTask({ name: `t${i}`, flagged: true });

    const result = await handleTaskList({ flagged: true, limit: 2 }, ctx);
    expect(result.data.tasks).toHaveLength(2);
    expect(result.pagination).toMatchObject({ hasMore: true });
    expect(result.pagination?.cursor).toEqual(expect.any(String));
    expect(result.meta.cacheHit).toBe(false);
  });

  it("propagates cacheHit into the response meta on a repeat call", async () => {
    const { ctx, adapter } = makeCtx();
    await adapter.createTask({ name: "a", flagged: true });
    await handleTaskList({ flagged: true, limit: 10 }, ctx);
    const second = await handleTaskList({ flagged: true, limit: 10 }, ctx);
    expect(second.meta.cacheHit).toBe(true);
  });

  it("surfaces service validation errors (unbounded query) to the caller", async () => {
    const { ctx } = makeCtx();
    await expect(handleTaskList({}, ctx)).rejects.toMatchObject({
      code: "OF_VALIDATION",
    });
  });
});

// ---------------------------------------------------------------------------
// Inbox filter
// ---------------------------------------------------------------------------

describe("handleTaskList — inbox filter", () => {
  it("returns only inbox tasks (no project) when inbox=true", async () => {
    const { ctx, adapter } = makeCtx();
    // createProject returns a ProjectId (not a Project object).
    const projId = await adapter.createProject({ name: "P" });
    await adapter.createTask({ name: "inbox-task" });
    await adapter.createTask({ name: "project-task", projectId: projId });

    const result = await handleTaskList({ inbox: true }, ctx);
    expect(result.data.tasks).toHaveLength(1);
    expect(result.data.tasks[0]?.name).toBe("inbox-task");
  });

  it("inbox=true acts as a valid filter (no unbounded-query error)", async () => {
    const { ctx } = makeCtx();
    await expect(handleTaskList({ inbox: true }, ctx)).resolves.toBeDefined();
  });

  it("rejects inbox=true combined with projectId", async () => {
    const { ctx } = makeCtx();
    await expect(
      handleTaskList({ inbox: true, projectId: "proj_000001" as never }, ctx),
    ).rejects.toMatchObject({ code: "OF_VALIDATION" });
  });
});

// ---------------------------------------------------------------------------
// Note preview (#775)
// ---------------------------------------------------------------------------

describe("handleTaskList — note preview truncation", () => {
  it("returns short notes inline (no truncation triplet) by default", async () => {
    const { ctx, adapter } = makeCtx();
    await adapter.createTask({ name: "short", note: "small note", flagged: true });

    const result = await handleTaskList({ flagged: true }, ctx);
    const task = result.data.tasks[0];
    expect(task).toBeDefined();
    expect((task as { note?: string }).note).toBe("small note");
    expect(task).not.toHaveProperty("notePreview");
    expect(task).not.toHaveProperty("noteTruncated");
    expect(task).not.toHaveProperty("noteLength");
  });

  it("truncates long notes and emits the preview triplet by default (200 chars)", async () => {
    const { ctx, adapter } = makeCtx();
    const longNote = "x".repeat(500);
    await adapter.createTask({ name: "long", note: longNote, flagged: true });

    const result = await handleTaskList({ flagged: true }, ctx);
    const task = result.data.tasks[0] as unknown as Record<string, unknown>;
    expect(task.note).toBeUndefined();
    expect(task.notePreview).toBe("x".repeat(200));
    expect(task.noteTruncated).toBe(true);
    expect(task.noteLength).toBe(500);
  });

  it("respects a custom notePreviewChars override", async () => {
    const { ctx, adapter } = makeCtx();
    await adapter.createTask({ name: "n", note: "y".repeat(300), flagged: true });

    const result = await handleTaskList({ flagged: true, notePreviewChars: 50 }, ctx);
    const task = result.data.tasks[0] as unknown as Record<string, unknown>;
    expect(task.notePreview).toBe("y".repeat(50));
    expect(task.noteLength).toBe(300);
  });

  it("returns the full note inline when notePreviewChars is -1", async () => {
    const { ctx, adapter } = makeCtx();
    const longNote = "z".repeat(500);
    await adapter.createTask({ name: "n", note: longNote, flagged: true });

    const result = await handleTaskList({ flagged: true, notePreviewChars: -1 }, ctx);
    const task = result.data.tasks[0] as unknown as Record<string, unknown>;
    expect(task.note).toBe(longNote);
    expect(task).not.toHaveProperty("notePreview");
    expect(task).not.toHaveProperty("noteTruncated");
  });
});

// ---------------------------------------------------------------------------
// Default-valued field elision (#774)
// ---------------------------------------------------------------------------

describe("handleTaskList — default-valued field elision (#774)", () => {
  it("omits default-valued fields by default (verbose absent → elide)", async () => {
    const { ctx, adapter } = makeCtx();
    // A vanilla, unflagged, uncompleted task with no tags / due / note
    await adapter.createTask({ name: "vanilla", flagged: true });
    // Re-query with flagged: true so the service accepts the request, but the
    // task itself is the one we inspect.
    const result = await handleTaskList({ flagged: true }, ctx);
    const task = result.data.tasks[0] as unknown as Record<string, unknown>;

    // Required identity fields stay
    expect(task.id).toEqual(expect.any(String));
    expect(task.name).toBe("vanilla");

    // Default-valued booleans omitted
    expect(task).not.toHaveProperty("completed");
    expect(task).not.toHaveProperty("dropped");
    expect(task).not.toHaveProperty("blocked");
    expect(task).not.toHaveProperty("sequential");
    expect(task).not.toHaveProperty("completedByChildren");

    // Empty array tagIds omitted
    expect(task).not.toHaveProperty("tagIds");
    // Null reference fields omitted
    expect(task).not.toHaveProperty("dueDate");
    expect(task).not.toHaveProperty("deferDate");
    expect(task).not.toHaveProperty("parentId");

    // Non-default value (flagged: true) IS preserved
    expect(task.flagged).toBe(true);
  });

  it("preserves non-default values", async () => {
    const { ctx, adapter } = makeCtx();
    const tagId = await adapter.createTag({ name: "x" });
    await adapter.createTask({
      name: "loaded",
      flagged: true,
      tagIds: [tagId],
      dueDate: "2026-12-01T00:00:00Z",
    });
    const result = await handleTaskList({ flagged: true }, ctx);
    const task = result.data.tasks[0] as unknown as Record<string, unknown>;
    expect(task.tagIds).toEqual([tagId]);
    expect(task.dueDate).toBe("2026-12-01T00:00:00Z");
    expect(task.flagged).toBe(true);
  });

  it("verbose: true returns the full unelided shape", async () => {
    const { ctx, adapter } = makeCtx();
    await adapter.createTask({ name: "vanilla", flagged: true });
    const result = await handleTaskList({ flagged: true, verbose: true }, ctx);
    const task = result.data.tasks[0] as unknown as Record<string, unknown>;
    // Every default-valued field present at its default
    expect(task.completed).toBe(false);
    expect(task.dropped).toBe(false);
    expect(task.blocked).toBe(false);
    expect(task.tagIds).toEqual([]);
    expect(task.dueDate).toBeNull();
    expect(task.deferDate).toBeNull();
    expect(task.parentId).toBeNull();
  });

  it("schema documents the verbose flag", () => {
    const desc = taskListInputSchema.shape.verbose.description ?? "";
    expect(desc.toLowerCase()).toContain("default");
    expect(desc.toLowerCase()).toContain("omit");
  });
});

// ---------------------------------------------------------------------------
// Field projection (#773)
// ---------------------------------------------------------------------------

describe("handleTaskList — field projection", () => {
  it("returns the elided task shape when fields is omitted (backwards-compatible)", async () => {
    const { ctx, adapter } = makeCtx();
    await adapter.createTask({ name: "t", flagged: true });
    const result = await handleTaskList({ flagged: true }, ctx);
    const task = result.data.tasks[0] as unknown as Record<string, unknown>;
    expect(task).toHaveProperty("name");
    expect(task).toHaveProperty("flagged");
    // Default fields are elided when fields[] is not specified
    expect(task).not.toHaveProperty("completed");
  });

  it("restricts the returned task to the requested fields plus id", async () => {
    const { ctx, adapter } = makeCtx();
    await adapter.createTask({ name: "t", note: "n", flagged: true });
    const result = await handleTaskList({ flagged: true, fields: ["name"] }, ctx);
    const task = result.data.tasks[0] as unknown as Record<string, unknown>;
    expect(Object.keys(task).sort()).toEqual(["id", "name"]);
  });

  it("with empty fields[] returns only id (the implicit minimum projection)", async () => {
    const { ctx, adapter } = makeCtx();
    await adapter.createTask({ name: "t", flagged: true });
    const result = await handleTaskList({ flagged: true, fields: [] }, ctx);
    const task = result.data.tasks[0] as unknown as Record<string, unknown>;
    expect(Object.keys(task)).toEqual(["id"]);
  });

  describe("skips availability when the projection drops it (#1142)", () => {
    async function serviceInputFor(fields: string[] | undefined) {
      const { ctx, adapter } = makeCtx();
      await adapter.createTask({ name: "t", flagged: true });
      const spy = vi.spyOn(ctx.taskService, "list");
      await handleTaskList({ flagged: true, ...(fields !== undefined ? { fields } : {}) }, ctx);
      return spy.mock.calls[0]?.[0];
    }

    it.each([[["name"]], [[]], [["name", "phantom"]]])(
      "fields %j asks the service not to compute availability",
      async (fields) => {
        expect(await serviceInputFor(fields)).toMatchObject({ computeAvailability: false });
      },
    );

    it.each([[undefined], [["available"]], [["availabilityUnknown"]], [["name", "available"]]])(
      "fields %j leaves availability on",
      async (fields) => {
        expect(await serviceInputFor(fields)).not.toHaveProperty("computeAvailability");
      },
    );
  });

  it("emits WARN_UNKNOWN_FIELDS for unrecognized names but proceeds with the valid subset", async () => {
    const { ctx, adapter } = makeCtx();
    await adapter.createTask({ name: "t", flagged: true });
    const result = await handleTaskList(
      { flagged: true, fields: ["name", "phantom", "alsoBad"] },
      ctx,
    );
    const task = result.data.tasks[0] as unknown as Record<string, unknown>;
    expect(Object.keys(task).sort()).toEqual(["id", "name"]);

    const warning = result.meta.warnings?.find((w) => w.code === "WARN_UNKNOWN_FIELDS");
    expect(warning).toBeDefined();
    expect(warning?.details).toMatchObject({ unknown: ["phantom", "alsoBad"] });
  });

  it("composes with note truncation: project keeps note, truncation kicks in", async () => {
    const { ctx, adapter } = makeCtx();
    await adapter.createTask({ name: "t", note: "x".repeat(500), flagged: true });
    const result = await handleTaskList({ flagged: true, fields: ["name", "note"] }, ctx);
    const task = result.data.tasks[0] as unknown as Record<string, unknown>;
    // Truncation replaces `note` with the triplet; `name` is still projected.
    expect(task.name).toBe("t");
    expect(task.notePreview).toBe("x".repeat(200));
    expect(task.noteTruncated).toBe(true);
    expect(task.noteLength).toBe(500);
    expect(task).not.toHaveProperty("note");
  });

  it("fields[] bypasses elide-defaults — requested fields are always returned even at their default value", async () => {
    const { ctx, adapter } = makeCtx();
    await adapter.createTask({ name: "t", flagged: true });
    // completed is false (the default) — without fields[] it would be elided;
    // with fields[] it should be preserved.
    const result = await handleTaskList({ flagged: true, fields: ["name", "completed"] }, ctx);
    const task = result.data.tasks[0] as unknown as Record<string, unknown>;
    expect(task).toHaveProperty("completed");
    expect(task.completed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// maxOutputBytes cap (#776)
// ---------------------------------------------------------------------------

describe("handleTaskList — maxOutputBytes cap (#776)", () => {
  it("does not add cap meta when maxOutputBytes is omitted", async () => {
    const { ctx, adapter } = makeCtx();
    for (let i = 0; i < 3; i++) await adapter.createTask({ name: `t${i}`, flagged: true });

    const result = await handleTaskList({ flagged: true }, ctx);
    expect(result.data.tasks).toHaveLength(3);
    expect(result.meta).not.toHaveProperty("truncatedAtCap");
    expect(result.meta).not.toHaveProperty("bytesReturned");
  });

  it("trims the page to the cap and signals truncation in meta + warnings", async () => {
    const { ctx, adapter } = makeCtx();
    for (let i = 0; i < 6; i++) await adapter.createTask({ name: `task-${i}`, flagged: true });

    // Measure the uncapped wire size, then cap to roughly a third to force a trim.
    const full = await handleTaskList({ flagged: true, limit: 50 }, ctx);
    const fullBytes = Buffer.byteLength(JSON.stringify(full.data.tasks), "utf8");
    const cap = Math.floor(fullBytes / 3);

    const result = await handleTaskList({ flagged: true, limit: 50, maxOutputBytes: cap }, ctx);

    expect(result.data.tasks.length).toBeGreaterThan(0);
    expect(result.data.tasks.length).toBeLessThan(6);
    expect(result.meta.truncatedAtCap).toBe(true);
    expect(result.meta.itemsReturned).toBe(result.data.tasks.length);
    // Reported bytes match the actual serialized array and stay within the cap
    // (more than one task fits, so the forward-progress override doesn't apply).
    expect(result.meta.bytesReturned).toBe(
      Buffer.byteLength(JSON.stringify(result.data.tasks), "utf8"),
    );
    expect(result.meta.bytesReturned).toBeLessThanOrEqual(cap);
    expect(result.pagination).toMatchObject({ hasMore: true });
    expect(result.pagination?.cursor).toEqual(expect.any(String));
    expect(result.meta.warnings?.some((w) => w.code === "WARN_RESULT_TRUNCATED")).toBe(true);
  });

  it("resumes correctly from the re-anchored cursor with no gaps or overlaps", async () => {
    const { ctx, adapter } = makeCtx();
    const created: string[] = [];
    for (let i = 0; i < 6; i++) {
      created.push(await adapter.createTask({ name: `task-${i}`, flagged: true }));
    }

    const full = await handleTaskList({ flagged: true, limit: 50 }, ctx);
    const cap = Math.floor(Buffer.byteLength(JSON.stringify(full.data.tasks), "utf8") / 3);

    // Walk every page using the cap-issued cursor; collect ids in order.
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 20; guard++) {
      const page = await handleTaskList(
        { flagged: true, limit: 50, maxOutputBytes: cap, ...(cursor ? { cursor } : {}) },
        ctx,
      );
      for (const t of page.data.tasks) seen.push((t as { id: string }).id);
      if (!page.pagination?.hasMore) break;
      cursor = page.pagination.cursor ?? undefined;
    }

    // Every created task appears exactly once, in creation (createdAt asc) order.
    expect(seen).toEqual(created);
    expect(new Set(seen).size).toBe(created.length);
  });

  it("does not truncate when the cap comfortably exceeds the payload", async () => {
    const { ctx, adapter } = makeCtx();
    for (let i = 0; i < 3; i++) await adapter.createTask({ name: `t${i}`, flagged: true });

    const result = await handleTaskList({ flagged: true, maxOutputBytes: 1_000_000 }, ctx);
    expect(result.data.tasks).toHaveLength(3);
    expect(result.meta).not.toHaveProperty("truncatedAtCap");
  });
});
