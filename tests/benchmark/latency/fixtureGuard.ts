/**
 * Fixture guard for the latency bench (#1143). Fails closed.
 *
 * The bench drives the real OmniFocus on the self-hosted runner, which is the
 * maintainer's live database (the integration suite uses it too). The
 * token-cost workflows the bench reuses were written for a hermetic
 * `InMemoryAdapter`: left alone they would drop tasks into the real inbox and
 * `weekly-review` would mark every real project due for review as reviewed.
 *
 * This wrapper sits at the adapter seam, below the tool handlers, so every
 * transport call it lets through is the real one being timed. It is an
 * allowlist:
 *
 * - **Reads** ({@link READS}) pass through: a reviewed list, one script each. `listProjectsDueForReview` is
 *   narrowed to the bench's own projects after the real call returns.
 * - **Creates** ({@link CREATES}) get the {@link BENCH_FIXTURE_PREFIX} name
 *   prefix the cleanup sweep deletes, and every ID they return is recorded.
 *   A create may only point at recorded objects (parent project, task,
 *   folder or tag; attached tags).
 * - **Writes** ({@link WRITES}) are refused, by throwing before the adapter
 *   call, unless every object they target or reference was recorded.
 * - **Everything else** (settings, sync, undo, perspectives, attachments,
 *   windows, plugins, and any method added to the adapter later) is refused.
 *
 * It also keeps fixtures out of the owner's Flagged and Forecast views until
 * the sweep runs: `flagged: true` is dropped and any due date is moved to
 * {@link FAR_FUTURE_DUE}. A rename in a write patch keeps the prefix, so a
 * fixture can't be renamed out of the sweep's reach. The write still takes the same script path (a due
 * date is still set), only the value changes. The shared workflows keep their
 * values, because token-cost measures bytes and runs in memory.
 *
 * `fixtureGuard.test.ts` runs every registered workflow through this guard
 * against an in-memory database seeded with "real" objects, and CI runs that
 * test before the bench touches OmniFocus.
 */

import type { OmniFocusAdapter } from "../../../src/adapter/OmniFocusAdapter.js";

/**
 * Name prefix for everything the bench creates. Starts with `mcp-fixture:`,
 * the exact prefix the cleanup sweep (`scripts/clean-integration-db.js`)
 * deletes.
 */
export const BENCH_FIXTURE_PREFIX = "mcp-fixture:bench ";

/** Due date given to fixtures in place of the workflow's: never in Forecast. */
export const FAR_FUTURE_DUE = "2099-12-31T12:00:00.000Z";

/** Thrown, before any adapter call, for a write the guard won't allow. */
export class FixtureGuardRefusal extends Error {
  override readonly name = "FixtureGuardRefusal";
}

type Method = keyof OmniFocusAdapter;

/**
 * Reads the bench may make, each mapped to the JXA script the router sends
 * it to (`ROUTING_TABLE` in `src/adapter/router.ts`). Every script here was
 * reviewed: it only reads, and it never touches a window, a perspective
 * selection or the undo stack. `fixtureGuard.test.ts` checks the routing and
 * scans each script for write and UI calls. The list is exactly the reads
 * the four workflows make; anything else, however read-like its name, is
 * refused. Two traps it deliberately leaves out: `evaluatePerspectiveRules`
 * creates (then deletes) a custom perspective and switches the front window,
 * and `evaluateCustomPerspective` switches the owner's window.
 */
export const READ_SCRIPTS: Readonly<Partial<Record<Method, string>>> = Object.freeze({
  listTasks: "task_list",
  getTasksMany: "task_get_many",
  searchTasks: "task_search",
  listProjects: "project_list",
  getProject: "project_get",
  listProjectsDueForReview: "review_list_due",
  getTag: "tag_get",
  getForecast: "forecast_get",
  evaluatePerspective: "perspective_evaluate",
});

/** Pure reads: passed through untouched (see {@link READ_SCRIPTS}). */
export const READS: ReadonlySet<Method> = new Set(Object.keys(READ_SCRIPTS) as Method[]);

/** Creates: prefixed, references checked, returned IDs recorded. */
export const CREATES: ReadonlySet<Method> = new Set<Method>([
  "createTask",
  "batchCreateTasks",
  "createProject",
  "createTag",
  "createFolder",
]);

/** Writes allowed only when every target and reference is a recorded fixture. */
export const WRITES: ReadonlySet<Method> = new Set<Method>([
  "updateTask",
  "completeTask",
  "uncompleteTask",
  "dropTask",
  "undropTask",
  "deleteTask",
  "moveTask",
  "batchMoveTasks",
  "batchUpdateTasks",
  "batchCompleteTasks",
  "batchUncompleteTasks",
  "batchDeleteTasks",
  "batchDropTasks",
  "batchUndropTasks",
  "setTaskAlarms",
  "clearTaskAlarms",
  "updateProject",
  "completeProject",
  "dropProject",
  "batchCompleteProjects",
  "batchDropProjects",
  "moveProject",
  "deleteProject",
  "markProjectReviewed",
  "setProjectReviewInterval",
  "setProjectNextReviewDate",
  "updateTag",
  "deleteTag",
  "updateFolder",
  "deleteFolder",
]);

// `reorderTask` is deliberately absent: its position nests references
// (`{ before }`, `{ after }`, `{ at, in: { projectId | parentId } }`) and the
// bench never reorders, so the default refusal covers it.

/** Input fields that point at another object, which must also be a fixture. */
const REF_FIELDS = ["projectId", "parentId", "folderId"] as const;
const REF_LIST_FIELDS = ["tagIds", "addTagIds", "removeTagIds"] as const;

type Loose = Record<string, unknown>;

/** A `{ … }` literal, not a `Date`, array or other class instance. */
function isPlainObject(x: unknown): x is Loose {
  if (x === null || typeof x !== "object" || Array.isArray(x)) return false;
  const proto: unknown = Object.getPrototypeOf(x);
  return proto === Object.prototype || proto === null;
}

/**
 * Wrap `adapter` so the bench can only create fixture-named objects and only
 * write to objects it created. See the module comment for the rules.
 */
export function guardFixtureWrites(
  adapter: OmniFocusAdapter,
  prefix: string = BENCH_FIXTURE_PREFIX,
): OmniFocusAdapter {
  const owned = new Set<string>();

  const refuse = (method: string, why: string): never => {
    throw new FixtureGuardRefusal(`fixture guard refused ${method}: ${why}`);
  };
  const requireOwned = (method: string, id: unknown, role: string): void => {
    if (typeof id !== "string" || !owned.has(id)) {
      refuse(method, `${role} ${JSON.stringify(id)} is not a bench fixture`);
    }
  };
  /** Every object an input or patch points at must be a fixture. */
  const checkRefs = (method: string, input: unknown): void => {
    if (input === null || typeof input !== "object") return;
    const o = input as Loose;
    for (const f of REF_FIELDS) {
      // `null` means "root / none": no object is referenced.
      if (o[f] !== undefined && o[f] !== null) requireOwned(method, o[f], f);
    }
    for (const f of REF_LIST_FIELDS) {
      const list = o[f];
      if (list === undefined) continue;
      if (!Array.isArray(list)) refuse(method, `${f} is not a list`);
      for (const id of list as unknown[]) requireOwned(method, id, f);
    }
  };
  /**
   * Rewrite a plain-object input or patch: keep the fixture out of the
   * owner's Flagged and Forecast views, and keep any (re)name under the
   * prefix so the sweep still finds it. Anything else (a `Date`, an alarm
   * list, a date string) passes through untouched.
   */
  const sanitize = <T>(input: T): T => {
    if (!isPlainObject(input)) return input;
    const o: Loose = { ...input };
    if (o.flagged === true) delete o.flagged;
    if (typeof o.dueDate === "string") o.dueDate = FAR_FUTURE_DUE;
    if (typeof o.name === "string" && !o.name.startsWith(prefix)) o.name = `${prefix}${o.name}`;
    return o as T;
  };
  const named = <T extends { name: string }>(input: T): T => sanitize(input);
  const record = <T>(id: T): T => {
    owned.add(String(id));
    return id;
  };

  const creates: Partial<OmniFocusAdapter> = {
    createTask: async (input) => {
      checkRefs("createTask", input);
      return record(await adapter.createTask(named(input)));
    },
    batchCreateTasks: async (inputs) => {
      for (const input of inputs) checkRefs("batchCreateTasks", input);
      const outcome = await adapter.batchCreateTasks(inputs.map(named));
      for (const s of outcome.succeeded) record(s.value);
      return outcome;
    },
    createProject: async (input) => {
      checkRefs("createProject", input);
      return record(await adapter.createProject(named(input)));
    },
    createTag: async (input) => {
      checkRefs("createTag", input);
      return record(await adapter.createTag(named(input)));
    },
    createFolder: async (input) => {
      checkRefs("createFolder", input);
      return record(await adapter.createFolder(named(input)));
    },
  };

  /**
   * Check a write's targets and references, and sanitize any patch. Argument shapes: `(id, patch?)`, `(items[])` with
   * `{ id, patch?, destination? }`, or `(id, destination)`.
   */
  const guardWrite = (method: Method, args: unknown[]): unknown[] => {
    const [first, second, ...rest] = args;
    if (Array.isArray(first)) {
      const items = first.map((item: unknown) => {
        if (item === null || typeof item !== "object") return refuse(method, "malformed item");
        const it = item as Loose;
        requireOwned(method, it.id, "target");
        checkRefs(method, it.patch);
        checkRefs(method, it.destination);
        return it.patch === undefined ? it : { ...it, patch: sanitize(it.patch) };
      });
      return [items, second, ...rest];
    }
    requireOwned(method, first, "target");
    checkRefs(method, second);
    return [first, sanitize(second), ...rest];
  };

  return new Proxy(adapter, {
    get(target, prop, _receiver) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof prop !== "string" || typeof value !== "function") return value;
      const method = prop as Method;
      if (method === "listProjectsDueForReview") {
        return async () =>
          (await adapter.listProjectsDueForReview()).filter((p) => owned.has(p.id));
      }
      if (READS.has(method)) return value.bind(target);
      if (CREATES.has(method)) return creates[method];
      if (WRITES.has(method)) {
        return (...args: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, guardWrite(method, args));
      }
      return () => refuse(prop, "not on the bench's allowlist");
    },
  });
}
