/**
 * Canonical buildTask + buildRepetition helpers for JXA scripts.
 *
 * Inlined into consumer scripts via the `// @inline _helpers/build_task.js`
 * directive expanded by scriptInlinerPlugin (ADR-0020). This file is not
 * loaded as a module at runtime — it is spliced as raw source into each
 * consumer's bundled string before `osascript` evaluates it.
 *
 * Shape and guards merge the prior 8 copies (task_get, task_list, task_create,
 * task_update, task_search, task_get_many, forecast_get, perspective_evaluate)
 * preserving every issue-referenced fix verbatim:
 *
 *   - #673 — `containingProject().class()` throws "Can't convert types" on
 *     real Project specifiers in OF 4.x; only the document responds. Treat
 *     the throw as "is a real project" so projectId resolves correctly.
 *   - #682 — per-element tag guard: a single bad tag must not abort the loop
 *     and zero-out tagIds, which would silently exclude the task from
 *     tagId-filter results.
 *   - #498 — `creationDate()` and `modificationDate()` may be truthy
 *     functions even on tasks where invocation throws "Can't get object."
 *     The call must be guarded, not just the property reference.
 *   - #1133 — `available` is derived by `deriveAvailability` below; OF 4.x
 *     has no `available()` / `effectivelyAvailable()` accessor.
 *   - #1142 — `options.availability === false` skips `deriveAvailability`
 *     and its Apple Events; the task then reads `available: false` with
 *     `availabilityUnknown: true`, the same shape as a failed read. Callers
 *     pass it only when the response won't carry either field.
 *
 * @param {object} task — JXA Task specifier
 * @param {{ availability?: boolean }} [options]
 * @returns {object} canonical Task shape per `src/domain/task.ts`
 */
// biome-ignore lint/correctness/noUnusedVariables: inlined into JXA consumers via @inline directive (ADR-0020).
function buildTask(task, options) {
  // OmniFocus 4.x note (#673): on a real Project specifier returned by
  // `task.containingProject()`, calling `.class()` throws "Can't convert
  // types". Only the document responds to `.class()` successfully. So:
  // treat a `.class()` throw as "is a real project", a successful return
  // as "is something else (document) — skip". The previous one-liner
  // (`cp.class() !== "document"`) let the throw escape the if-condition
  // and the outer try/catch swallowed the whole block, leaving projectId
  // null even when the task was correctly assigned to a project.
  let projectId = null;
  // Kept for deriveAvailability: the project specifier (null when the task
  // has none) and whether `containingProject()` itself threw.
  let project = null;
  let projectReadFailed = false;
  try {
    const cp = task.containingProject();
    if (cp) {
      let isDocument = false;
      try {
        isDocument = cp.class() === "document";
      } catch (_classErr) {
        /* OF 4.x: real projects throw here — leave isDocument false */
      }
      if (!isDocument) {
        project = cp;
        projectId = cp.id();
      }
    }
  } catch (_e) {
    // Leave projectId null (the #673 contract), but remember the read failed
    // so availability doesn't mistake "unknown project" for "no project".
    if (project === null) projectReadFailed = true;
  }

  let parentId = null;
  try {
    const pt = task.parentTask();
    if (pt) parentId = pt.id();
  } catch (_e) {
    /* OF 4.x: property access may not exist on all object types — default used */
  }

  const tagIds = [];
  try {
    const tags = task.tags();
    for (let i = 0; i < tags.length; i++) {
      // Guard per-element: a single bad tag object must not abort the loop
      // and zero-out all tagIds, which would silently exclude this task
      // from tagId-filter results (see #682).
      try {
        tagIds.push(tags[i].id());
      } catch (_tagErr) {
        /* OF 4.x: individual tag specifier may throw on .id() — skip element */
      }
    }
  } catch (_e) {
    /* OF 4.x: property access may not exist on all object types — default used */
  }

  let deferDate = null;
  try {
    const dd = task.deferDate();
    if (dd) deferDate = dd.toISOString();
  } catch (_e) {
    /* OF 4.x: property access may not exist on all object types — default used */
  }

  let dueDate = null;
  try {
    const due = task.dueDate();
    if (due) dueDate = due.toISOString();
  } catch (_e) {
    /* OF 4.x: property access may not exist on all object types — default used */
  }

  let completedAt = null;
  try {
    const cd = task.completionDate();
    if (cd) completedAt = cd.toISOString();
  } catch (_e) {
    /* OF 4.x: property access may not exist on all object types — default used */
  }

  let dropped = false;
  try {
    dropped = task.dropped();
  } catch (_e) {
    /* OF 4.x: property access may not exist on all object types — default used */
  }

  let estimatedMinutes = null;
  try {
    const em = task.estimatedMinutes();
    if (em != null) estimatedMinutes = em;
  } catch (_e) {
    /* OF 4.x: property access may not exist on all object types — default used */
  }

  let note = null;
  try {
    note = task.note() || null;
  } catch (_e) {
    /* OF 4.x: property access may not exist on all object types — default used */
  }

  // noteHtml is intentionally omitted from all task responses — use note_get_html
  // to retrieve HTML note content on demand. See perf issue #791.

  let flagged = false;
  try {
    flagged = task.flagged();
  } catch (_e) {
    /* OF 4.x: property access may not exist on all object types — default used */
  }

  let completed = false;
  try {
    completed = task.completed();
  } catch (_e) {
    /* OF 4.x: property access may not exist on all object types — default used */
  }

  let sequential = false;
  try {
    sequential = task.sequential();
  } catch (_e) {
    /* OF 4.x: property access may not exist on all object types — default used */
  }

  let completedByChildren = false;
  try {
    completedByChildren = task.containsSingletonActions();
  } catch (_e) {
    /* OF 4.x: property access may not exist on all object types — default used */
  }

  let blocked = false;
  let blockedReadFailed = false;
  try {
    blocked = task.blocked();
  } catch (_e) {
    // `blocked` stays false on the wire, but availability treats it as unknown.
    blockedReadFailed = true;
  }

  // Not computed → not known: reuse the fail-closed shape rather than a
  // confident `false` (#1142).
  const availability =
    options && options.availability === false
      ? { available: false, unknown: true }
      : deriveAvailability(task, {
          completed: completed,
          dropped: dropped,
          blocked: blocked,
          blockedReadFailed: blockedReadFailed,
          deferDate: deferDate,
          project: project,
          projectId: projectId,
          projectReadFailed: projectReadFailed,
        });

  // Guard against "Can't get object." thrown when invoking these — see #498.
  // JXA reports creationDate/modificationDate as truthy functions even on
  // tasks where invocation throws. The call must be guarded, not just the
  // property reference.
  let createdAt;
  try {
    createdAt = task.creationDate().toISOString();
  } catch (_e) {
    createdAt = new Date().toISOString();
  }

  let modifiedAt;
  try {
    modifiedAt = task.modificationDate().toISOString();
  } catch (_e) {
    modifiedAt = new Date().toISOString();
  }

  const built = {
    id: task.id(),
    name: task.name(),
    note: note,
    noteHtml: null,
    projectId: projectId,
    parentId: parentId,
    tagIds: tagIds,
    deferDate: deferDate,
    dueDate: dueDate,
    estimatedMinutes: estimatedMinutes,
    flagged: flagged,
    completed: completed,
    completedAt: completedAt,
    dropped: dropped,
    droppedAt: null,
    available: availability.available,
    blocked: blocked,
    sequential: sequential,
    completedByChildren: completedByChildren,
    repetition: buildRepetition(task),
    createdAt: createdAt,
    modifiedAt: modifiedAt,
  };
  // Present only when true, so the common case costs no wire bytes.
  if (availability.unknown) built.availabilityUnknown = true;
  return built;
}

// Availability (#1133). OmniFocus 4's JXA `task` class declares no
// `available` or `effectively available` property (see vendor/OmniFocus.sdef
// and the generated _types/omnifocus.d.ts), so `task.available()` and
// `task.effectivelyAvailable()` throw "Can't convert types." The old code
// swallowed that and reported every task as unavailable. Derive it instead
// from sdef-declared properties. The result matches OF's own
// `numberOfAvailableTasks()` counts; it differs from OmniJS `taskStatus` for
// action groups and on-hold tags (both noted below):
//
//   available = not blocked (an action group counts as unblocked when it has
//               an available child — see below)
//             && not effectively completed / dropped (task or any ancestor)
//             && effective defer date (own or inherited) is unset or not after now
//             && the containing project, if any, has effective status "active"
//                (not on hold, done or dropped; a dropped folder makes its
//                projects' effective status "dropped", verified live on OF
//                4.8.8 — see review_list_due.js)
//
// An inbox task has no containing project (sdef: "missing value"), so the
// project leg doesn't apply to it.
//
// Action groups: OF 4's JXA reports `blocked: true` for any task with
// open children, so `blocked()` alone would mark every action group
// unavailable. When `blocked()` is true, read `numberOfAvailableTasks()`
// (sdef: "available direct children"): more than zero means the group is
// actionable through its children; zero means it is genuinely blocked (a
// leaf has no children, so it reads zero too). This reproduces OF's own
// `numberOfAvailableTasks()` for every project and action group in a live
// read-only check (OF 4.8.x, #1141), including sequential groups (exactly
// one available child). Note that OmniJS `taskStatus` reports such groups
// as Blocked, so the OmniJS transport reads them as unavailable.
//
// Not covered: on-hold tags. OF can treat a task whose tag is on hold as
// unavailable, but the sdef declares no tag status (it is a runtime extra,
// see sdef-overrides.d.ts) and the multi-tag rule is unverified here, so a
// task held only by an on-hold tag still reads available unless `blocked()`
// already reflects it.
//
// One rule serves every consumer. The removed `effectiveAvailability`
// option used to switch between `available()` and `effectivelyAvailable()`;
// neither exists, and a "raw" availability that ignores an on-hold project
// or an inherited defer date would contradict OmniFocus's UI and the OmniJS
// transport, so there is nothing meaningful left to switch between.
//
// Failure policy: a read that throws must never turn into a confident
// answer. Each leg either proves the task unavailable (return false now), or
// passes, or can't be read. If no leg proves the task unavailable but one
// couldn't be read, the result is `available: false` with
// `availabilityUnknown: true`. A fallback read is used only in the direction
// it can prove:
//   - `blocked()` throws → unknown. Nothing else reports sequential blocking.
//   - `blocked()` is true and `numberOfAvailableTasks()` throws → unknown
//     (can't tell a blocked leaf from an actionable group).
//   - `effectivelyCompleted()` / `effectivelyDropped()` throw → the task's own
//     `completed` / `dropped` (checked first) can prove "unavailable" but
//     can't rule out a completed or dropped parent → unknown.
//   - `effectiveDeferDate()` throws → own `deferDate` in the future proves
//     "unavailable"; otherwise an inherited defer can't be ruled out → unknown.
//   - `containingProject()` throws → `inInbox()` true means there is no
//     project to check; anything else → unknown.
//   - project `effectiveStatus()` throws → `status()` other than active proves
//     "unavailable"; "active" can't rule out a dropped folder → unknown.
//     An unrecognised status string → unknown. The project read (fallback
//     included) is cached per project for the run; see readProjectStatus.
function deriveAvailability(task, own) {
  if (own.completed || own.dropped) return { available: false, unknown: false };

  // `blocked()` was already read by buildTask; reuse it to save an Apple Event.
  let unknown = own.blockedReadFailed === true;
  if (own.blocked) {
    // An action group with open children reads blocked; it's actionable when
    // at least one child is available. Only blocked tasks pay this read.
    try {
      if (!(task.numberOfAvailableTasks() > 0)) return { available: false, unknown: false };
    } catch (_e) {
      unknown = true;
    }
  }
  const now = Date.now();

  try {
    if (task.effectivelyCompleted()) return { available: false, unknown: false };
  } catch (_e) {
    unknown = true;
  }

  try {
    if (task.effectivelyDropped()) return { available: false, unknown: false };
  } catch (_e) {
    unknown = true;
  }

  try {
    const edd = task.effectiveDeferDate();
    if (edd && edd.getTime() > now) return { available: false, unknown: false };
  } catch (_e) {
    if (own.deferDate && Date.parse(own.deferDate) > now) {
      return { available: false, unknown: false };
    }
    unknown = true;
  }

  if (own.project) {
    const read = readProjectStatus(own.project, own.projectId);
    if (read.status === "on hold" || read.status === "done" || read.status === "dropped") {
      return { available: false, unknown: false };
    }
    if (read.status !== "active" || !read.fromEffective) unknown = true;
  } else if (own.projectReadFailed) {
    let inbox = false;
    try {
      inbox = task.inInbox() === true;
    } catch (_e) {
      inbox = false;
    }
    if (!inbox) unknown = true;
  }

  return { available: !unknown, unknown: unknown };
}

// A project's status, read once per project per script run (#1142). Every
// task in a project shares the answer, so an unscoped `task_list` would
// otherwise pay one or two Apple Events per task for the same value. The
// cache lives inside `run()` (the helper is spliced there), so each run
// starts empty and never sees a status from an earlier call. A project
// whose `id()` couldn't be read has no key and is read uncached.
const projectStatusById = new Map();

/**
 * @param {any} project — JXA Project specifier
 * @param {string|null} projectId
 * @returns {{ status: string|null, fromEffective: boolean }}
 */
function readProjectStatus(project, projectId) {
  if (projectId !== null && projectStatusById.has(projectId)) {
    return projectStatusById.get(projectId);
  }
  let raw = null;
  let fromEffective = true;
  try {
    raw = project.effectiveStatus();
  } catch (_e) {
    fromEffective = false;
    try {
      raw = project.status();
    } catch (_e2) {
      raw = null;
    }
  }
  // OF 4.8.8 returns "active status" / "on hold status" / "done status" /
  // "dropped status"; older builds (and the sandbox) omit the suffix.
  const read = {
    status: typeof raw === "string" ? raw.replace(/ status$/, "") : null,
    fromEffective: fromEffective,
  };
  if (projectId !== null) projectStatusById.set(projectId, read);
  return read;
}

// OmniFocus 4.x note (#1071): the JXA RepetitionRule specifier does NOT expose
// `method()` / `unit()` / `steps()` — those are undefined and throw
// "rr.method is not a function". The previous body called them and the
// try/catch swallowed the throw, so EVERY repetition read returned null even
// when a rule was set (the write was fixed separately in #938). The members
// that actually exist on OF 4.x are two string properties:
//   - `rr.recurrence`        — the RFC 5545 RRULE, e.g. "FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH"
//   - `rr.repetitionMethod`  — a human-readable method name (see METHOD_BY_LABEL)
// So we parse the RRULE back into the canonical domain shape. This is the
// inverse of the FREQ_BY_UNIT / ICAL_DAYS / method maps in task_update.js;
// keep the two in sync.
function buildRepetition(task) {
  try {
    const rr = task.repetitionRule();
    if (!rr) return null;

    // recurrence is the canonical signal; without it there is no rule to report.
    const recurrence = rr.recurrence;
    if (!recurrence || typeof recurrence !== "string") return null;

    // Parse the RRULE "KEY=VALUE;KEY=VALUE" into a lookup.
    const parts = {};
    const segments = recurrence.split(";");
    for (let i = 0; i < segments.length; i++) {
      const eq = segments[i].indexOf("=");
      if (eq > 0) parts[segments[i].slice(0, eq)] = segments[i].slice(eq + 1);
    }

    const UNIT_BY_FREQ = {
      MINUTELY: "minutes",
      HOURLY: "hours",
      DAILY: "days",
      WEEKLY: "weeks",
      MONTHLY: "months",
      YEARLY: "years",
    };
    const unit = UNIT_BY_FREQ[parts.FREQ];
    if (!unit) return null; // unknown/absent FREQ — can't represent it faithfully

    const steps = parts.INTERVAL ? parseInt(parts.INTERVAL, 10) : 1;

    // repetitionMethod is a human string on OF 4.x — map it back to the enum.
    // "fixed repetition" -> fixed; "due after completion" -> due-again;
    // "start after completion" -> start-again. Default to fixed if unrecognized.
    const METHOD_BY_LABEL = {
      "fixed repetition": "fixed",
      "due after completion": "due-again",
      "start after completion": "start-again",
    };
    let method = "fixed";
    try {
      const label = rr.repetitionMethod;
      if (label && METHOD_BY_LABEL[label]) method = METHOD_BY_LABEL[label];
    } catch (_methodErr) {
      /* repetitionMethod absent — keep the fixed default */
    }

    const result = { method: method, unit: unit, steps: steps };

    // Weekly weekday list: BYDAY=MO,WE,FR (plain day codes, no position prefix).
    const WEEKDAY_BY_ICAL = {
      SU: "sunday",
      MO: "monday",
      TU: "tuesday",
      WE: "wednesday",
      TH: "thursday",
      FR: "friday",
      SA: "saturday",
    };
    if (unit === "weeks" && parts.BYDAY) {
      const codes = parts.BYDAY.split(",");
      const weekdays = [];
      for (let i = 0; i < codes.length; i++) {
        const name = WEEKDAY_BY_ICAL[codes[i]];
        if (name) weekdays.push(name);
      }
      if (weekdays.length > 0) result.weekdays = weekdays;
    }

    // Monthly anchor: either BYMONTHDAY=15 (day) or BYDAY=2TU / BYDAY=-1FR (position).
    if (unit === "months") {
      if (parts.BYMONTHDAY) {
        const day = parseInt(parts.BYMONTHDAY, 10);
        if (!Number.isNaN(day)) result.monthlyAnchor = { day: day };
      } else if (parts.BYDAY) {
        // Positional form: optional leading signed integer then the 2-letter day.
        const m = parts.BYDAY.match(/^(-?\d+)([A-Z]{2})$/);
        if (m) {
          const pos = parseInt(m[1], 10);
          const weekday = WEEKDAY_BY_ICAL[m[2]];
          if (weekday) {
            // MonthlyAnchor (src/domain/task.ts) only admits positions
            // 1..4 or "last" (-1). RRULE permits others (BYDAY=5TU, -2TU);
            // omit the anchor for those rather than emit a position the
            // RepetitionRuleSchema rejects when the rule is written back.
            if (pos === -1) {
              result.monthlyAnchor = { weekday: weekday, position: "last" };
            } else if (pos >= 1 && pos <= 4) {
              result.monthlyAnchor = { weekday: weekday, position: pos };
            }
          }
        }
      }
    }

    return result;
  } catch (_e) {
    return null;
  }
}
