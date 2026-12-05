/**
 * Integration tests for `JxaTransport` — project domain methods.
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
 * This suite is **quarantined (#1145)**. The first CI run after the move failed these
 * against the runner's live OmniFocus, and the failures tripped the transport
 * circuit for the suites after them:
 * - markProjectReviewed: `ScriptError` -1708 "Message not understood". OmniFocus
 *   has no `markReviewed` AppleScript command (not in `vendor/OmniFocus.sdef`),
 *   and the router sends this method to JXA, so `project_mark_reviewed` fails
 *   against real OmniFocus.
 * - moveProject to root: `ScriptError` from `project_move`.
 * - dropProject: the project is still `active` afterwards.
 *
 * Run with:
 *   OMNIFOCUS_INTEGRATION=1 OMNIFOCUS_QUARANTINE=1 pnpm vitest run --no-file-parallelism tests/integration/JxaTransport.projects.test.ts
 *
 * @see src/adapter/jxa/JxaTransport.projects.test.ts — unit tests (no OF required)
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JxaTransport } from "../../src/adapter/jxa/JxaTransport.js";
import type { ProjectId } from "../../src/domain/ids.js";
import { RUN_QUARANTINED_LIVE_SUITE } from "../lib/quarantine.js";

describe.skipIf(!RUN_QUARANTINED_LIVE_SUITE)(
  "JxaTransport — project integration [quarantine]",
  () => {
    const t = new JxaTransport();
    let createdProjectId: ProjectId;

    beforeAll(async () => {
      createdProjectId = await t.createProject({ name: "mcp-fixture:jxa_project" });
    });

    afterAll(async () => {
      if (createdProjectId) {
        await t.deleteProject(createdProjectId).catch(() => {
          /* already deleted */
        });
      }
    });

    it("createProject returns a valid ID", () => {
      expect(typeof createdProjectId).toBe("string");
      expect(createdProjectId.length).toBeGreaterThan(0);
    });

    it("getProject returns the created project", async () => {
      const project = await t.getProject(createdProjectId);
      expect(project.id).toBe(createdProjectId);
      expect(project.name).toBe("mcp-fixture:jxa_project");
      expect(project.status).toBe("active");
    });

    it("listProjects includes the created project", async () => {
      const projects = await t.listProjects();
      const found = projects.find((p) => p.id === createdProjectId);
      expect(found).toBeDefined();
      expect(found?.name).toBe("mcp-fixture:jxa_project");
    });

    it("updateProject renames the project", async () => {
      await t.updateProject(createdProjectId, { name: "mcp-fixture:jxa_project_renamed" });
      const project = await t.getProject(createdProjectId);
      expect(project.name).toBe("mcp-fixture:jxa_project_renamed");
    });

    it("markProjectReviewed does not throw", async () => {
      await expect(t.markProjectReviewed(createdProjectId)).resolves.toBeUndefined();
    });

    it("moveProject to null folderId (root) does not throw", async () => {
      // Pass folderId: null to place the project at the root (no containing folder).
      // Idempotent when the project is already at root — safe for any OF state.
      await expect(t.moveProject(createdProjectId, { folderId: null })).resolves.toBeUndefined();
    });

    it("completeProject marks the project as completed", async () => {
      // Use a separate short-lived fixture so this does not interfere with the
      // drop/delete tests that follow (completed and dropped are exclusive states).
      let tmpId: ProjectId | undefined;
      try {
        tmpId = await t.createProject({ name: "mcp-fixture:jxa_complete_project" });
        await t.completeProject(tmpId);
        const project = await t.getProject(tmpId);
        expect(project.status).toBe("completed");
      } finally {
        if (tmpId !== undefined) {
          await t.deleteProject(tmpId).catch(() => {
            /* best-effort cleanup */
          });
        }
      }
    });

    it("dropProject drops the project", async () => {
      await t.dropProject(createdProjectId);
      const project = await t.getProject(createdProjectId);
      expect(project.status).toBe("dropped");
    });

    it("deleteProject removes the project", async () => {
      await t.deleteProject(createdProjectId);
      const projects = await t.listProjects();
      const found = projects.find((p) => p.id === createdProjectId);
      expect(found).toBeUndefined();
    });
  },
);
