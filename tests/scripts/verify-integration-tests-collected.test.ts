/**
 * Unit tests for the integration-collector check (#1145).
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  collectorRoots,
  uncollectedIntegrationTests,
} from "../../scripts/verify-integration-tests-collected.js";

describe("collectorRoots", () => {
  it("reads the path filters after `vitest run`, skipping flags", () => {
    expect(
      collectorRoots("OMNIFOCUS_INTEGRATION=1 vitest run tests/integration --testTimeout=90000"),
    ).toEqual(["tests/integration"]);
  });

  it("reads several roots and normalizes ./ and trailing slashes", () => {
    expect(collectorRoots("vitest run ./tests/integration/ src/live --bail=1")).toEqual([
      "tests/integration",
      "src/live",
    ]);
  });

  it("stops at a shell operator", () => {
    expect(collectorRoots("vitest run tests/integration && echo done")).toEqual([
      "tests/integration",
    ]);
  });

  it("returns nothing when the script has no `vitest run`", () => {
    expect(collectorRoots("node scripts/x.js")).toEqual([]);
  });

  it("matches the real package.json script", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
      scripts: Record<string, string>;
    };
    const script = pkg.scripts["test:integration"];
    expect(script).toBeDefined();
    expect(collectorRoots(script ?? "")).toContain("tests/integration");
  });
});

describe("uncollectedIntegrationTests", () => {
  const roots = ["tests/integration"];

  it("flags an integration test beside the code", () => {
    expect(
      uncollectedIntegrationTests(
        ["src/adapter/jxa/JxaTransport.tasks.integration.test.ts", "src/adapter/jxa/x.test.ts"],
        roots,
      ),
    ).toEqual(["src/adapter/jxa/JxaTransport.tasks.integration.test.ts"]);
  });

  it("accepts integration tests under a collector root, at any depth", () => {
    expect(
      uncollectedIntegrationTests(
        ["tests/integration/a.integration.test.ts", "tests/integration/sub/b.integration.test.ts"],
        roots,
      ),
    ).toEqual([]);
  });

  it("does not treat a sibling directory with the same prefix as collected", () => {
    expect(
      uncollectedIntegrationTests(["tests/integration-old/a.integration.test.ts"], roots),
    ).toEqual(["tests/integration-old/a.integration.test.ts"]);
  });

  it("ignores ordinary test files", () => {
    expect(uncollectedIntegrationTests(["src/foo.test.ts", "tests/unit/x.test.ts"], roots)).toEqual(
      [],
    );
  });
});
