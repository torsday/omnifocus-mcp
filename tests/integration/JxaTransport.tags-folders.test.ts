/**
 * Integration tests for `JxaTransport` — tag and folder domain methods.
 *
 * These tests require a running OmniFocus instance and are gated behind the
 * `OMNIFOCUS_INTEGRATION=1` environment variable. They exercise real JXA
 * calls via `osascript` rather than a mocked spawner.
 *
 * Every object is named with the `mcp-fixture:` prefix, so if the suite dies
 * before `afterAll`, `scripts/clean-integration-db.js` (run by CI after every
 * integration job) sweeps what it left. Moved here from `src/` in #1145; the
 * old `__mcp_test_*` names were invisible to that sweep.
 *
 * The tag suite below is **quarantined (#1145)**; the folder suite passed and
 * still gates. The first CI run after the move failed these
 * against the runner's live OmniFocus, and the failures tripped the transport
 * circuit for the suites after them:
 * - listTags / deleteTag: `tag_list` over the whole live database exceeds the
 *   30s JXA timeout.
 * - updateTag rename: `tag_update` exceeds 30s; updateTag status: NotFound -1728.
 *
 * Run with:
 *   OMNIFOCUS_INTEGRATION=1 OMNIFOCUS_QUARANTINE=1 pnpm vitest run --no-file-parallelism tests/integration/JxaTransport.tags-folders.test.ts
 *
 * @see src/adapter/jxa/JxaTransport.tags-folders.test.ts — unit tests (no OF required)
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JxaTransport } from "../../src/adapter/jxa/JxaTransport.js";
import type { FolderId, TagId } from "../../src/domain/ids.js";
import { RUN_QUARANTINED_LIVE_SUITE } from "../lib/quarantine.js";

const INTEGRATION = process.env.OMNIFOCUS_INTEGRATION === "1";

describe.skipIf(!RUN_QUARANTINED_LIVE_SUITE)("JxaTransport — tag integration [quarantine]", () => {
  const t = new JxaTransport();
  let createdTagId: TagId;

  beforeAll(async () => {
    createdTagId = await t.createTag({ name: "mcp-fixture:jxa_tag" });
  });

  afterAll(async () => {
    if (createdTagId) {
      await t.deleteTag(createdTagId).catch(() => {
        /* already deleted */
      });
    }
  });

  it("createTag returns a valid ID", () => {
    expect(typeof createdTagId).toBe("string");
    expect(createdTagId.length).toBeGreaterThan(0);
  });

  it("getTag returns the created tag", async () => {
    const tag = await t.getTag(createdTagId);
    expect(tag.id).toBe(createdTagId);
    expect(tag.name).toBe("mcp-fixture:jxa_tag");
    expect(tag.status).toBe("active");
  });

  it("listTags includes the created tag", async () => {
    const tags = await t.listTags();
    const found = tags.find((tag) => tag.id === createdTagId);
    expect(found).toBeDefined();
    expect(found?.name).toBe("mcp-fixture:jxa_tag");
  });

  it("updateTag renames the tag", async () => {
    await t.updateTag(createdTagId, { name: "mcp-fixture:jxa_tag_renamed" });
    const tag = await t.getTag(createdTagId);
    expect(tag.name).toBe("mcp-fixture:jxa_tag_renamed");
  });

  it("updateTag sets status to on-hold", async () => {
    await t.updateTag(createdTagId, { status: "on-hold" });
    const tag = await t.getTag(createdTagId);
    expect(tag.status).toBe("on-hold");
  });

  it("deleteTag removes the tag", async () => {
    await t.deleteTag(createdTagId);
    const tags = await t.listTags();
    const found = tags.find((tag) => tag.id === createdTagId);
    expect(found).toBeUndefined();
  });
});

describe.skipIf(!INTEGRATION)("JxaTransport — folder integration", () => {
  const t = new JxaTransport();
  let createdFolderId: FolderId;

  beforeAll(async () => {
    createdFolderId = await t.createFolder({ name: "mcp-fixture:jxa_folder" });
  });

  afterAll(async () => {
    if (createdFolderId) {
      await t.deleteFolder(createdFolderId).catch(() => {
        /* already deleted */
      });
    }
  });

  it("createFolder returns a valid ID", () => {
    expect(typeof createdFolderId).toBe("string");
    expect(createdFolderId.length).toBeGreaterThan(0);
  });

  it("getFolder returns the created folder", async () => {
    const folder = await t.getFolder(createdFolderId);
    expect(folder.id).toBe(createdFolderId);
    expect(folder.name).toBe("mcp-fixture:jxa_folder");
    expect(folder.parentId).toBeNull();
  });

  it("listFolders includes the created folder", async () => {
    const folders = await t.listFolders();
    const found = folders.find((f) => f.id === createdFolderId);
    expect(found).toBeDefined();
    expect(found?.name).toBe("mcp-fixture:jxa_folder");
  });

  it("updateFolder renames the folder", async () => {
    await t.updateFolder(createdFolderId, { name: "mcp-fixture:jxa_folder_renamed" });
    const folder = await t.getFolder(createdFolderId);
    expect(folder.name).toBe("mcp-fixture:jxa_folder_renamed");
  });

  it("deleteFolder removes the folder", async () => {
    await t.deleteFolder(createdFolderId);
    const folders = await t.listFolders();
    const found = folders.find((f) => f.id === createdFolderId);
    expect(found).toBeUndefined();
  });
});
