/**
 * `TaskService` — service-layer surface for task queries.
 *
 * Wraps the `OmniFocusAdapter` with the 30s LRU read cache (ADR-0006) and
 * applies the `task_list` business rules on top of the adapter's lower-level
 * `listTasks` primitive:
 *
 * 1. **Validation gate** — reject unbounded queries (no filter, no limit, no
 *    cursor) with a `ValidationError` that tells the agent exactly what to
 *    add. DESIGN §15 forbids unbounded pagination.
 * 2. **Filter translation** — the MCP-facing filter shape (`tagIds[]`,
 *    `completed: "any"|"only"|"exclude"`) is richer than the adapter's
 *    primitive (`tagId`, `completed?: boolean`). The service maps between
 *    the two, pushing what it can to the adapter and post-filtering the
 *    rest (multi-tag intersection).
 * 3. **Stable sort + cursor pagination** — tasks are ordered `(createdAt
 *    ASC, id ASC)` so inserts mid-pagination don't re-shuffle emitted
 *    pages. Cursors carry a `filterHash` so swapping filters mid-sequence
 *    fails loud rather than silently skipping pages (ADR-0013 contract).
 * 4. **Cache key** — `search:tasks:<filterHash>:<limit>:<cursor|'first'>`. Every
 *    task mutation in the cache's scope (`task:<id>`) invalidates
 *    these entries; the service never needs to think about it.
 *
 * The service is a thin pure module: construct with `{ adapter, cache }` and
 * call `list(input)`. No mutable state.
 *
 * @see DESIGN.md §6.5 — cache strategy
 * @see DESIGN.md §15 — pagination contract
 * @see DESIGN.md §26 — reference implementation for task_list
 * @see docs/adr/0006-read-cache-strategy.md
 */

import { z } from "zod";
import type {
  ListTasksOptions,
  OmniFocusAdapter,
  TaskFilter,
} from "../adapter/OmniFocusAdapter.js";
import { isIsoDateString, isRelativeDateShortcut, resolveRelativeDate } from "../domain/dates.js";
import type { ProjectId, TagId, TaskId } from "../domain/ids.js";
import { buildTaskLinks } from "../domain/links.js";
import type { Task } from "../domain/task.js";
import { ValidationError } from "../errors/index.js";
import {
  type CursorPayload,
  decodeCursor,
  encodeCursor,
  hashFilter,
  isAfterCursor,
} from "../pagination/cursor.js";
import { resolveIncludeLinks, resolveIncludeSubtasks } from "../state/sessionState.js";

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

/** How the MCP tool layer expresses `completed`. Adapter uses boolean. */
export type CompletedMode = "any" | "only" | "exclude";

/** Zod schema for task sort fields (used by the tool layer). */
export const TaskSortBySchema = z.enum(["dueDate", "createdAt", "modifiedAt", "name"]);

/** Fields that tasks can be sorted by. */
export type TaskSortBy = z.infer<typeof TaskSortBySchema>;

/**
 * Input to {@link TaskService.list}. Matches the `task_list` MCP tool schema
 * (DESIGN §26). All fields are optional, but the service requires at least
 * one of `limit`, `cursor`, or a non-empty filter — unbounded queries are
 * rejected (DESIGN §15).
 */
export interface TaskListInput {
  projectId?: ProjectId;
  tagIds?: TagId[];
  flagged?: boolean;
  available?: boolean;
  completed?: CompletedMode;
  dueBefore?: string;
  dueAfter?: string;
  deferredBefore?: string;
  parentId?: TaskId;
  /** Field to sort by. Default "createdAt". */
  sortBy?: TaskSortBy;
  /** Sort direction. Default "asc". */
  sortDirection?: "asc" | "desc";
  /**
   * Return only tasks modified strictly after this timestamp.
   * ISO-8601 with offset, or a relative shortcut (today, yesterday, this-week…).
   * Relative shortcuts are resolved server-side to local midnight.
   */
  updatedSince?: string;
  /**
   * When `true`, restrict to the OmniFocus Inbox — tasks that have no project
   * assignment. Cannot be combined with `projectId` or `parentId`.
   */
  inbox?: boolean;
  /** 1..1000; service default is 200 when caller omits and any filter is set. */
  limit?: number;
  cursor?: string;
  /**
   * When `true`, returned tasks carry a `_links` HATEOAS block (self, project,
   * parent, tags). Default `false` — the block is omitted entirely to save
   * payload size. Get the underlying IDs from `id`, `projectId`, `parentId`,
   * and `tagIds` on the task directly.
   */
  includeLinks?: boolean;
  /**
   * `false` when the caller's response won't carry `available` or
   * `availabilityUnknown` (a `fields` projection without them), so the
   * transport can skip the per-task availability reads (#1142). Not part of
   * the filter hash, so cursors stay valid across `fields` changes; it is
   * part of the cache key, so a skipped page never answers a caller that
   * needs availability. See {@link ListTasksOptions.computeAvailability}.
   */
  computeAvailability?: boolean;
}

export interface TaskGetInput {
  id: TaskId;
  /**
   * Default false. When false, the response includes `subtaskIds` (IDs of direct subtasks)
   * and `subtaskCount` but not the full subtask bodies. When true, `subtasks` contains the
   * full Task shape for each direct subtask. Use `task_get_many({ ids: subtaskIds })` to
   * fetch specific subtasks when you need their detail.
   */
  includeSubtasks?: boolean;
  /** See {@link TaskListInput.includeLinks}. Applies to the returned task and any subtasks. */
  includeLinks?: boolean;
}

export interface TaskGetResult {
  task: Task;
  /** IDs of direct subtasks. Present when includeSubtasks=false (the default). */
  subtaskIds?: TaskId[];
  /** Count of direct subtasks. Present when includeSubtasks=false (the default). */
  subtaskCount?: number;
  /** Full subtask bodies. Present only when includeSubtasks=true. */
  subtasks?: Task[];
  cacheHit: boolean;
}

/** Result of {@link TaskService.list} — the service returns the domain payload plus pagination. */
export interface TaskListResult {
  tasks: Task[];
  /** Opaque cursor for the next page, or `null` if the current page exhausted the match set. */
  nextCursor: string | null;
  /** True if a next page exists (equivalent to `nextCursor !== null`). */
  hasMore: boolean;
  /** True if this response was served from the cache rather than the adapter. */
  cacheHit: boolean;
}

/**
 * Minimum cache-surface the service uses. We type against this narrow shape
 * (rather than the concrete `OmniFocusLruCache`) so tests can inject a stub
 * without pulling in `lru-cache`.
 */
export interface ReadCache {
  wrap<T>(key: string, factory: () => Promise<T>): Promise<T>;
  has(key: string): boolean;
}

export interface TaskServiceDeps {
  adapter: OmniFocusAdapter;
  cache: ReadCache;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 1000;

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class TaskService {
  private readonly adapter: OmniFocusAdapter;
  private readonly cache: ReadCache;

  constructor(deps: TaskServiceDeps) {
    this.adapter = deps.adapter;
    this.cache = deps.cache;
  }

  /**
   * List tasks matching `input`. See {@link TaskListInput} for the filter
   * surface; see {@link TaskListResult} for the return shape.
   *
   * @throws ValidationError — unbounded query (no filter/limit/cursor);
   *   invalid limit (outside 1..1000); malformed cursor; cursor filter-hash
   *   mismatch (filters changed mid-sequence); adapter-raised input errors.
   */
  async list(input: TaskListInput): Promise<TaskListResult> {
    const limit = this.resolveLimit(input);
    this.assertBounded(input, limit);

    const normalized = this.normalize(input);
    const filterHash = hashFilter(normalized as unknown as Record<string, unknown>);

    const cursor = input.cursor !== undefined ? decodeCursor(input.cursor, filterHash) : undefined;

    const computeAvailability = input.computeAvailability !== false;
    const cacheKey = this.cacheKeyFor(filterHash, limit, input.cursor, computeAvailability);
    const cacheHit = this.cache.has(cacheKey);

    // The cached payload is the final page slice — not the adapter's raw list —
    // so cursor pagination remains stable under cache re-use. `_links` is
    // injected post-cache so toggling includeLinks doesn't fragment the cache.
    const { tasks: bareTasks, nextCursor } = await this.cache.wrap(cacheKey, async () =>
      this.fetchPage(input, normalized, cursor, limit, filterHash, { computeAvailability }),
    );

    const tasks = resolveIncludeLinks(input.includeLinks)
      ? bareTasks.map((t) => ({ ...t, _links: buildTaskLinks(t) }))
      : bareTasks;

    return {
      tasks,
      nextCursor,
      hasMore: nextCursor !== null,
      cacheHit,
    };
  }

  /**
   * Build a continuation cursor anchored at `task`, as though it were the last
   * item of a page produced for `input`.
   *
   * The response byte-cap (#776) uses this to resume at the last *kept* task
   * when the wire-size cap trims a page before its natural boundary: reusing
   * `list()`'s exact normalization guarantees the filter-hash and sort value
   * match what the next `list({ cursor })` call expects. Keep this in lockstep
   * with {@link encodeNextCursor} — both anchor on the same `taskSortValue`.
   */
  cursorForListItem(task: Task, input: TaskListInput): string {
    const normalized = this.normalize(input);
    const filterHash = hashFilter(normalized as unknown as Record<string, unknown>);
    return encodeCursor({
      lastId: task.id,
      lastSortValue: taskSortValue(task, normalized.sortBy),
      filterHash,
    });
  }

  /**
   * Fetch a single task by ID.
   *
   * Optionally attaches the task's flat subtask list (all tasks with `parentId === id`).
   * The caller rebuilds the tree via `parentId` linkage — the service returns a flat array.
   * Results are cached under a key that invalidates on any task mutation.
   *
   * @throws {NotFound} when the task ID does not exist in OmniFocus
   * @throws {OmniFocusNotRunning} when OmniFocus is not running
   */
  async get(input: TaskGetInput): Promise<TaskGetResult> {
    const includeSubtasks = resolveIncludeSubtasks(input.includeSubtasks);
    const includeLinks = resolveIncludeLinks(input.includeLinks);
    const cacheKey = `task:${input.id}:${includeSubtasks ? "with-subtasks" : "ids-only"}`;
    const cacheHit = this.cache.has(cacheKey);

    // Cache the bare (link-free) payload — `_links` is injected post-cache so
    // toggling includeLinks doesn't fragment the cache.
    const payload = await this.cache.wrap(cacheKey, async () => {
      const task = await this.adapter.getTask(input.id);
      // Always fetch subtask list — needed for IDs even when bodies not requested.
      const subtaskList = await this.adapter.listTasks({ parentId: input.id });
      if (includeSubtasks) {
        return { task, subtasks: subtaskList };
      }
      const subtaskIds = subtaskList.map((t) => t.id);
      return { task, subtaskIds, subtaskCount: subtaskIds.length };
    });

    const task = includeLinks
      ? { ...payload.task, _links: buildTaskLinks(payload.task) }
      : payload.task;
    const subtasks = includeLinks
      ? payload.subtasks?.map((t) => ({ ...t, _links: buildTaskLinks(t) }))
      : payload.subtasks;

    return {
      task,
      ...(payload.subtaskIds !== undefined ? { subtaskIds: payload.subtaskIds } : {}),
      ...(payload.subtaskCount !== undefined ? { subtaskCount: payload.subtaskCount } : {}),
      ...(subtasks !== undefined ? { subtasks } : {}),
      cacheHit,
    };
  }

  // -- Internal: page assembly -------------------------------------------

  private async fetchPage(
    input: TaskListInput,
    normalized: NormalizedFilter,
    cursor: CursorPayload | undefined,
    limit: number,
    filterHash: string,
    options: ListTasksOptions,
  ): Promise<{ tasks: Task[]; nextCursor: string | null }> {
    const adapterFilter = this.toAdapterFilter(input, normalized);
    const raw = await this.adapter.listTasks(adapterFilter, options);

    // Post-filter: multi-tag intersection (adapter only supports a single tag).
    const postFiltered =
      normalized.tagIds.length > 1
        ? raw.filter((t) => normalized.tagIds.every((id) => t.tagIds.includes(id)))
        : raw;

    // Post-filter: updatedSince — keep only tasks modified strictly after the
    // threshold. Compare as instants, not strings: modifiedAt is always UTC
    // (`...Z`) but the threshold may carry a non-UTC offset (or resolve to a
    // local-offset string via a relative shortcut), and lexicographic
    // comparison across different offsets is not an instant comparison.
    const { updatedSince } = normalized;
    const updatedSinceMs = updatedSince !== undefined ? Date.parse(updatedSince) : undefined;
    const afterUpdatedSince =
      updatedSinceMs !== undefined
        ? postFiltered.filter((t) => Date.parse(t.modifiedAt) > updatedSinceMs)
        : postFiltered;

    // Stable sort: (sortValue, id ASC). Null values sort last regardless of direction.
    const { sortBy, sortDirection } = normalized;
    const getSortValue = (t: Task): string | null => taskSortValue(t, sortBy);

    const sorted = [...afterUpdatedSince].sort((a, b) => {
      const av = getSortValue(a);
      const bv = getSortValue(b);
      // Nulls last regardless of direction
      if (av === null && bv === null) return a.id < b.id ? -1 : 1;
      if (av === null) return 1;
      if (bv === null) return -1;
      if (av !== bv) {
        const cmp = av < bv ? -1 : 1;
        return sortDirection === "asc" ? cmp : -cmp;
      }
      // Stable tie-break: id ASC
      return a.id < b.id ? -1 : 1;
    });

    const afterCursor =
      cursor !== undefined
        ? sorted.filter((t) =>
            isAfterCursor({ id: t.id, sortValue: getSortValue(t) }, cursor, sortDirection),
          )
        : sorted;

    const page = afterCursor.slice(0, limit);
    const hasMore = afterCursor.length > limit;
    const nextCursor = hasMore ? this.encodeNextCursor(page, filterHash, getSortValue) : null;

    // Bare tasks — `_links` is injected by the public `list()` method only when
    // the caller opts in. Caching link-free results keeps the cache compact.
    return { tasks: page, nextCursor };
  }

  // -- Internal: validation ----------------------------------------------

  private resolveLimit(input: TaskListInput): number {
    if (input.limit === undefined) return DEFAULT_LIMIT;
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_LIMIT) {
      throw new ValidationError(
        `limit must be an integer between 1 and ${MAX_LIMIT}; got ${input.limit}.`,
        {
          suggestion: `Pass a limit between 1 and ${MAX_LIMIT}, or omit to use the default of ${DEFAULT_LIMIT}.`,
          details: { field: "limit", value: input.limit },
        },
      );
    }
    return input.limit;
  }

  /**
   * Reject unbounded queries: no filter, no limit, no cursor. An explicit
   * `limit` or `cursor` counts as a bound. Any non-empty filter counts.
   */
  private assertBounded(input: TaskListInput, _limit: number): void {
    if (input.limit !== undefined || input.cursor !== undefined) return;
    if (this.hasAnyFilter(input)) return;
    throw new ValidationError(
      "task_list requires at least one filter, limit, or cursor. Unbounded queries are rejected.",
      {
        suggestion: "Provide a filter or a limit.",
        details: { field: "filter|limit|cursor" },
      },
    );
  }

  private hasAnyFilter(input: TaskListInput): boolean {
    return (
      input.projectId !== undefined ||
      (input.tagIds !== undefined && input.tagIds.length > 0) ||
      input.flagged !== undefined ||
      input.available !== undefined ||
      input.completed !== undefined ||
      input.dueBefore !== undefined ||
      input.dueAfter !== undefined ||
      input.deferredBefore !== undefined ||
      input.parentId !== undefined ||
      input.updatedSince !== undefined ||
      input.inbox === true
    );
  }

  // -- Internal: filter normalization ------------------------------------

  private normalize(input: TaskListInput): NormalizedFilter {
    // Dedupe + sort tagIds so filterHash is stable under caller-side reordering.
    // Inputs are already branded TagIds (validated at the tool boundary); the
    // Set/sort preserves branding without re-casting.
    const tagIds: TagId[] =
      input.tagIds !== undefined
        ? [...new Set(input.tagIds)].sort((a, b) => a.localeCompare(b))
        : [];
    // Resolve updatedSince: accept ISO-8601 or a relative shortcut.
    let updatedSince: string | undefined;
    if (input.updatedSince !== undefined) {
      if (isIsoDateString(input.updatedSince)) {
        updatedSince = input.updatedSince;
      } else if (isRelativeDateShortcut(input.updatedSince)) {
        updatedSince = resolveRelativeDate(input.updatedSince);
      } else {
        throw new ValidationError(
          `updatedSince must be an ISO-8601 timestamp with offset or a relative shortcut (today, yesterday, this-week, next-week, end-of-week, end-of-month). Got: "${input.updatedSince}".`,
          {
            details: { field: "updatedSince", value: input.updatedSince },
            suggestion:
              "Pass an ISO-8601 string with offset (e.g. '2026-04-21T10:00:00-07:00') or a shortcut like 'today'.",
          },
        );
      }
    }

    // inbox=true is incompatible with projectId or parentId (inbox tasks have none)
    if (input.inbox && (input.projectId !== undefined || input.parentId !== undefined)) {
      throw new ValidationError(
        "inbox filter cannot be combined with projectId or parentId — inbox tasks have no project assignment.",
        {
          suggestion: "Remove projectId/parentId when filtering by inbox.",
          details: { field: "inbox" },
        },
      );
    }

    return {
      projectId: input.projectId,
      tagIds,
      flagged: input.flagged,
      available: input.available,
      completed: input.completed,
      dueBefore: input.dueBefore,
      dueAfter: input.dueAfter,
      deferredBefore: input.deferredBefore,
      parentId: input.parentId,
      sortBy: input.sortBy ?? "createdAt",
      sortDirection: input.sortDirection ?? "asc",
      updatedSince,
      inbox: input.inbox,
    };
  }

  private toAdapterFilter(_input: TaskListInput, n: NormalizedFilter): TaskFilter {
    const filter: TaskFilter = {};
    if (n.projectId !== undefined) filter.projectId = n.projectId;
    if (n.parentId !== undefined) filter.parentId = n.parentId;
    if (n.tagIds.length === 1) {
      // Push single-tag filters down; multi-tag does an intersection post-fetch.
      const single = n.tagIds[0];
      if (single !== undefined) filter.tagId = single;
    }
    if (n.flagged !== undefined) filter.flagged = n.flagged;
    if (n.available !== undefined) filter.available = n.available;
    if (n.dueBefore !== undefined) filter.dueBefore = n.dueBefore;
    if (n.dueAfter !== undefined) filter.dueAfter = n.dueAfter;
    if (n.deferredBefore !== undefined) filter.deferredBefore = n.deferredBefore;

    // `completed` mode maps to the adapter's boolean `completed` filter:
    //   "only"    → completed=true
    //   "exclude" → completed=false
    //   "any"     → omit (no filter)
    //   undefined → omit (no default applied at the service layer; the tool
    //               schema may apply its own default before reaching here)
    if (n.completed === "only") filter.completed = true;
    else if (n.completed === "exclude") filter.completed = false;

    if (n.inbox === true) filter.inbox = true;

    return filter;
  }

  // -- Internal: cache key + cursor --------------------------------------

  private cacheKeyFor(
    filterHash: string,
    limit: number,
    cursor: string | undefined,
    computeAvailability: boolean,
  ): string {
    // Prefix chosen to align with the `search:*` invalidation scope if we
    // decide to widen it later; for now, treat task list results as
    // task-scoped (every task:* invalidation also wipes them).
    // `limit` is part of the key (the cached value is the limit-sized page
    // slice) but deliberately NOT part of the filterHash, so cursors survive
    // limit changes mid-sequence. A page built without availability (#1142)
    // carries placeholder `available` values, so it gets its own key.
    const suffix = computeAvailability ? "" : ":no-availability";
    return `search:tasks:${filterHash}:${limit}:${cursor ?? "first"}${suffix}`;
  }

  private encodeNextCursor(
    page: Task[],
    filterHash: string,
    getSortValue: (t: Task) => string | null,
  ): string {
    const last = page[page.length - 1];
    if (last === undefined) {
      // Unreachable: hasMore implies at least one emitted task.
      throw new ValidationError("Internal: cannot encode cursor for empty page.");
    }
    return encodeCursor({
      lastId: last.id,
      lastSortValue: getSortValue(last),
      filterHash,
    });
  }
}

/**
 * Sort-field accessor shared by page assembly ({@link TaskService.fetchPage})
 * and cursor construction ({@link TaskService.cursorForListItem},
 * {@link TaskService.encodeNextCursor}). They MUST stay in lockstep — a
 * divergence here silently breaks pagination by emitting a cursor whose
 * `lastSortValue` doesn't match how the next page is sorted (the #760 / #802
 * class of bug). Null sort values sort last regardless of direction.
 */
function taskSortValue(t: Task, sortBy: TaskSortBy): string | null {
  switch (sortBy) {
    case "dueDate":
      return t.dueDate ?? null;
    case "modifiedAt":
      return t.modifiedAt;
    case "name":
      return t.name;
    default:
      return t.createdAt;
  }
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface NormalizedFilter {
  projectId: ProjectId | undefined;
  tagIds: TagId[];
  flagged: boolean | undefined;
  available: boolean | undefined;
  completed: CompletedMode | undefined;
  dueBefore: string | undefined;
  dueAfter: string | undefined;
  deferredBefore: string | undefined;
  parentId: TaskId | undefined;
  sortBy: TaskSortBy;
  sortDirection: "asc" | "desc";
  /** Resolved ISO-8601 timestamp (relative shortcuts already expanded). */
  updatedSince: string | undefined;
  inbox: boolean | undefined;
}
