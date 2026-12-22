import { ConvexError, v, type Infer, type ObjectType } from "convex/values";
import { makeFunctionReference } from "convex/server";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalAction,
  internalMutation,
  mutation,
  query,
  type QueryCtx,
} from "./_generated/server";
import { getCurrentUserOrThrow } from "./users";
import { hasUserRole } from "./lib/roles";
import {
  copiedClassFields,
  copiedClassValidator,
  duplicationInputs,
} from "./lib/classDuplicationValidators";
import { expandClassSchedule, hasCompleteSchedule } from "./lib/scheduling";
import { isValidIsoDate } from "./lib/enrollmentValidation";
import { isRolloverEnrollmentEligible } from "../shared/class-publication";

type Inputs = ObjectType<typeof duplicationInputs>;
type Snapshot = Infer<typeof copiedClassValidator>;
const BATCH_SIZE = 100;
type StepArgs = { job: Id<"classDuplicationJobs">; revision: number };
// Explicit references avoid coupling the worker's types to the full generated API.
const workerReference = makeFunctionReference<"action", StepArgs, null>(
  "classDuplication:work",
);
const batchReference = makeFunctionReference<"mutation", StepArgs, null>(
  "classDuplication:processBatch",
);
const failureReference = makeFunctionReference<
  "mutation",
  StepArgs & { error: string },
  null
>("classDuplication:fail");

async function requireAdmin(ctx: QueryCtx) {
  const user = await getCurrentUserOrThrow(ctx);
  if (!hasUserRole(user, "admin"))
    throw new ConvexError("Admin access required.");
  return user;
}
function validateRange(start: string, end: string) {
  if (!isValidIsoDate(start) || !isValidIsoDate(end) || start > end) {
    throw new ConvexError(
      "Enter a valid start and end date in chronological order.",
    );
  }
}
function snapshotClass(source: Doc<"classes">): Snapshot {
  return Object.fromEntries(
    Object.keys(copiedClassFields)
      .filter((key) => source[key as keyof Snapshot] !== undefined)
      .map((key) => [key, source[key as keyof Snapshot]]),
  ) as Snapshot;
}
async function digest(value: unknown) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(value)),
  );
  return Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
async function prepare(ctx: QueryCtx, args: Inputs) {
  const source = await ctx.db.get(args.sourceSeasonId);
  if (!source) throw new ConvexError("Source season not found.");
  validateRange(source.startDate, source.endDate);
  if (
    !isValidIsoDate(args.rosterDate) ||
    args.rosterDate < source.startDate ||
    args.rosterDate > source.endDate
  ) {
    throw new ConvexError(
      "The roster date must fall within the source season.",
    );
  }
  if (args.copyEnrollments && args.prorateTuition === undefined)
    throw new ConvexError(
      "Choose Full month or Prorate for copied enrollments.",
    );
  const destination =
    "seasonId" in args.destination
      ? await ctx.db.get(args.destination.seasonId)
      : { ...args.destination, name: args.destination.name.trim() };
  if (!destination) throw new ConvexError("Destination season not found.");
  if (
    "seasonId" in args.destination &&
    args.destination.seasonId === source._id
  )
    throw new ConvexError("Choose a different destination season.");
  if (!destination.name.trim()) throw new ConvexError("Enter a season name.");
  validateRange(destination.startDate, destination.endDate);
  const ids = [...new Set(args.classIds)].sort();
  if (!ids.length) throw new ConvexError("Select at least one class.");
  const links = await ctx.db
    .query("seasonClasses")
    .withIndex("bySeason", (q) => q.eq("season", source._id))
    .collect();
  const sourceIds = new Set(links.map((link) => link.class));
  const destinationId =
    "seasonId" in args.destination ? args.destination.seasonId : undefined;
  const destinationLinks = destinationId
    ? await ctx.db
        .query("seasonClasses")
        .withIndex("bySeason", (q) => q.eq("season", destinationId))
        .collect()
    : [];
  const destinationClasses = await Promise.all(
    destinationLinks.map((link) => ctx.db.get(link.class)),
  );
  const holidays = await ctx.db.query("holidays").collect();
  const students = new Map<Id<"students">, Doc<"students"> | null>();
  const items = [];
  for (const id of ids) {
    if (!sourceIds.has(id))
      throw new ConvexError(
        "A selected class is no longer in the source season. Review again.",
      );
    const sourceClass = await ctx.db.get(id);
    if (!sourceClass || sourceClass.duplicationInProgress)
      throw new ConvexError(
        "A selected class is unavailable or still being copied.",
      );
    if (destinationId) {
      const prior = await ctx.db
        .query("classDuplicationItems")
        .withIndex("bySourceDestination", (q) =>
          q.eq("sourceClass", id).eq("destinationSeason", destinationId),
        )
        .first();
      if (prior)
        throw new ConvexError(
          `${sourceClass.title} has already been selected for copying into this season. Open its existing duplication job.`,
        );
    }
    const classSnapshot = snapshotClass(sourceClass);
    const schedule = {
      ...sourceClass,
      startDate: destination.startDate,
      endDate: destination.endDate,
    };
    const lessonDates = expandClassSchedule(schedule, holidays);
    const studentIds = new Set<Id<"students">>();
    if (args.copyEnrollments && sourceClass.enrollmentMode !== "per_session") {
      const enrollments = await ctx.db
        .query("classEnrollments")
        .withIndex("byClass", (q) => q.eq("classId", id))
        .collect();
      for (const enrollment of enrollments) {
        if (!students.has(enrollment.student))
          students.set(
            enrollment.student,
            await ctx.db.get(enrollment.student),
          );
        if (
          isRolloverEnrollmentEligible(
            enrollment,
            students.get(enrollment.student)?.status,
            sourceClass,
            args.rosterDate,
          )
        )
          studentIds.add(enrollment.student);
      }
    }
    const warnings: string[] = [];
    if (!hasCompleteSchedule(schedule))
      warnings.push("Complete the schedule to generate lessons.");
    else if (!lessonDates.length)
      warnings.push(
        "No lessons fall within these dates after holiday exclusions.",
      );
    if (sourceClass.enrollmentMode === "per_session")
      warnings.push("Per-session signups and trials will not be copied.");
    if (
      destinationClasses.some(
        (row) =>
          row?.title.trim().toLowerCase() ===
          sourceClass.title.trim().toLowerCase(),
      )
    )
      warnings.push(
        "A class with this title already exists in the destination. A separate class will be created.",
      );
    if (
      sourceClass.capacity !== undefined &&
      studentIds.size > sourceClass.capacity
    )
      warnings.push("Copied enrollment count exceeds this class’s capacity.");
    items.push({
      sourceClass: id,
      classSnapshot,
      studentIds: [...studentIds].sort(),
      lessonDates,
      warnings,
      sourceState: {
        status: sourceClass.status,
        startDate: sourceClass.startDate ?? null,
        endDate: sourceClass.endDate ?? null,
      },
    });
  }
  items.sort(
    (a, b) =>
      a.classSnapshot.title.localeCompare(b.classSnapshot.title) ||
      a.sourceClass.localeCompare(b.sourceClass),
  );
  const warnings =
    source.startDate <= destination.endDate &&
    destination.startDate <= source.endDate
      ? [
          "The seasons overlap. Publishing both may count overlapping enrollments toward tuition.",
        ]
      : [];
  // Another admin may have confirmed the same new season since preview.
  const matchingSeasonIds = destinationId
    ? []
    : (await ctx.db.query("seasons").collect())
        .filter(
          (season) =>
            season.name.trim().toLowerCase() ===
              destination.name.toLowerCase() &&
            season.startDate === destination.startDate &&
            season.endDate === destination.endDate,
        )
        .map((season) => season._id);
  if (matchingSeasonIds.length) {
    warnings.push(
      "A season with this name and dates already exists. Choose it as the destination to avoid creating another season.",
    );
  }
  const fingerprint = await digest({
    matchingSeasonIds,
    source,
    destination,
    items,
    warnings,
    rosterDate: args.rosterDate,
    copyEnrollments: args.copyEnrollments,
    prorateTuition: args.prorateTuition ?? null,
  });
  return { destination, items, warnings, fingerprint };
}

export const options = query({
  args: {
    sourceSeasonId: v.optional(v.id("seasons")),
    destinationSeasonId: v.optional(v.id("seasons")),
  },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const seasons = (await ctx.db.query("seasons").collect()).sort((a, b) =>
      b.startDate.localeCompare(a.startDate),
    );
    const links = args.sourceSeasonId
      ? await ctx.db
          .query("seasonClasses")
          .withIndex("bySeason", (q) => q.eq("season", args.sourceSeasonId!))
          .collect()
      : [];
    const classes = [];
    for (const id of new Set(links.map((link) => link.class))) {
      const row = await ctx.db.get(id);
      if (!row) continue;
      const prior = args.destinationSeasonId
        ? await ctx.db
            .query("classDuplicationItems")
            .withIndex("bySourceDestination", (q) =>
              q
                .eq("sourceClass", id)
                .eq("destinationSeason", args.destinationSeasonId!),
            )
            .first()
        : null;
      classes.push({
        id,
        title: row.title,
        status: row.status,
        schedule: row.scheduleSummary ?? "",
        busy: !!row.duplicationInProgress,
        copiedClassId: prior?.complete ? prior.destinationClass : undefined,
        jobId: prior?.job,
      });
    }
    const [running, failed, recent] = await Promise.all([
      ctx.db
        .query("classDuplicationJobs")
        .withIndex("byStatus", (q) => q.eq("status", "running"))
        .order("desc")
        .collect(),
      ctx.db
        .query("classDuplicationJobs")
        .withIndex("byStatus", (q) => q.eq("status", "failed"))
        .order("desc")
        .collect(),
      ctx.db
        .query("classDuplicationJobs")
        .withIndex("byStatus", (q) => q.eq("status", "completed"))
        .order("desc")
        .take(10),
    ]);
    const jobs = [...running, ...failed, ...recent];
    return {
      seasons,
      classes: classes.sort((a, b) => a.title.localeCompare(b.title)),
      jobs: jobs.map((job) => ({
        id: job._id,
        status: job.status,
        completed: job.completed,
        total: job.total,
        destinationSeason: job.destinationSeason,
      })),
    };
  },
});
export const preview = query({
  args: duplicationInputs,
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const result = await prepare(ctx, args);
    return {
      fingerprint: result.fingerprint,
      destination: {
        name: result.destination.name,
        startDate: result.destination.startDate,
        endDate: result.destination.endDate,
      },
      warnings: result.warnings,
      classes: result.items.map((item) => ({
        id: item.sourceClass,
        title: item.classSnapshot.title,
        lessons: item.lessonDates.length,
        enrollments: item.studentIds.length,
        warnings: item.warnings,
      })),
    };
  },
});
export const start = mutation({
  args: { ...duplicationInputs, fingerprint: v.string(), token: v.string() },
  handler: async (
    ctx,
    { fingerprint, token, ...args },
  ): Promise<Id<"classDuplicationJobs">> => {
    const actor = await requireAdmin(ctx);
    if (!token || token.length > 100)
      throw new ConvexError("Invalid duplication request token.");
    const request = JSON.stringify({
      ...args,
      classIds: [...new Set(args.classIds)].sort(),
    });
    const existing = await ctx.db
      .query("classDuplicationJobs")
      .withIndex("byToken", (q) => q.eq("token", token))
      .unique();
    if (existing) {
      if (existing.actor !== actor._id || existing.request !== request)
        throw new ConvexError(
          "This request token was already used for another operation.",
        );
      return existing._id;
    }
    const result = await prepare(ctx, args);
    if (result.fingerprint !== fingerprint)
      throw new ConvexError(
        "The source data or destination changed. Refresh the review before duplicating.",
      );
    const destinationSeason =
      "seasonId" in args.destination
        ? args.destination.seasonId
        : await ctx.db.insert("seasons", {
            name: result.destination.name,
            startDate: result.destination.startDate,
            endDate: result.destination.endDate,
          });
    const job = await ctx.db.insert("classDuplicationJobs", {
      token,
      request,
      actor: actor._id,
      sourceSeason: args.sourceSeasonId,
      destinationSeason,
      startDate: result.destination.startDate,
      endDate: result.destination.endDate,
      rosterDate: args.rosterDate,
      copyEnrollments: args.copyEnrollments,
      prorateTuition: args.prorateTuition,
      status: "running",
      total: result.items.length,
      completed: 0,
      revision: 0,
      updatedAt: Date.now(),
    });
    for (const [order, item] of result.items.entries()) {
      await ctx.db.insert("classDuplicationItems", {
        job,
        order,
        sourceClass: item.sourceClass,
        destinationSeason,
        classSnapshot: item.classSnapshot,
        studentIds: item.studentIds,
        lessonDates: item.lessonDates,
        enrollmentCursor: 0,
        sessionCursor: 0,
        complete: false,
      });
    }
    await ctx.scheduler.runAfter(0, workerReference, {
      job,
      revision: 0,
    });
    return job;
  },
});
export const progress = query({
  args: { job: v.id("classDuplicationJobs") },
  handler: async (ctx, { job }) => {
    await requireAdmin(ctx);
    const row = await ctx.db.get(job);
    if (!row) return null;
    const items = await ctx.db
      .query("classDuplicationItems")
      .withIndex("byJobOrder", (q) => q.eq("job", job))
      .collect();
    return {
      id: row._id,
      destinationSeason: row.destinationSeason,
      status: row.status,
      completed: row.completed,
      total: row.total,
      error: row.error,
      updatedAt: row.updatedAt,
      classes: items.map((item) => ({
        title: item.classSnapshot.title,
        classId: item.destinationClass,
        complete: item.complete,
        enrollments: item.enrollmentCursor,
        totalEnrollments: item.studentIds.length,
        lessons: item.sessionCursor,
        totalLessons: item.lessonDates.length,
      })),
    };
  },
});
export const retry = mutation({
  args: { job: v.id("classDuplicationJobs") },
  handler: async (ctx, { job }) => {
    await requireAdmin(ctx);
    const row = await ctx.db.get(job);
    if (!row) throw new ConvexError("Duplication job not found.");
    if (row.status === "completed") return;
    if (row.status === "running" && Date.now() - row.updatedAt < 120_000)
      throw new ConvexError(
        "This copy is still running. Please wait before retrying.",
      );
    const revision = row.revision + 1;
    await ctx.db.patch(job, {
      status: "running",
      error: undefined,
      revision,
      updatedAt: Date.now(),
    });
    await ctx.scheduler.runAfter(0, workerReference, {
      job,
      revision,
    });
  },
});
const stepArgs = { job: v.id("classDuplicationJobs"), revision: v.number() };
export const processBatch = internalMutation({
  args: stepArgs,
  handler: async (ctx, { job, revision }): Promise<void> => {
    const row = await ctx.db.get(job);
    if (!row || row.status !== "running" || row.revision !== revision) return;
    const destination = await ctx.db.get(row.destinationSeason);
    if (
      !destination ||
      destination.startDate !== row.startDate ||
      destination.endDate !== row.endDate
    )
      throw new ConvexError(
        "Destination season dates changed. Restore the confirmed dates before retrying.",
      );
    const item = await ctx.db
      .query("classDuplicationItems")
      .withIndex("byJobOrder", (q) =>
        q.eq("job", job).eq("order", row.completed),
      )
      .unique();
    if (!item) throw new ConvexError("Duplication checkpoint is missing.");
    let classId = item.destinationClass;
    if (!classId) {
      classId = await ctx.db.insert("classes", {
        ...item.classSnapshot,
        startDate: row.startDate,
        endDate: row.endDate,
        status: "draft",
        scheduleVersion: 1,
        underattended: false,
        publicationHold: true,
        duplicationInProgress: true,
        duplicationJob: job,
      });
      await ctx.db.insert("seasonClasses", {
        class: classId,
        season: row.destinationSeason,
      });
      await ctx.db.patch(item._id, { destinationClass: classId });
    } else if (!(await ctx.db.get(classId)))
      throw new ConvexError("The destination class was removed while copying.");
    const studentBatch = item.studentIds.slice(
      item.enrollmentCursor,
      item.enrollmentCursor + BATCH_SIZE,
    );
    for (const student of studentBatch) {
      await ctx.db.insert("classEnrollments", {
        classId,
        student,
        status: "enrolled",
        startDate: row.startDate,
        endDate: row.endDate,
        prorateTuition: row.prorateTuition,
        requestedBy: row.actor,
        updatedAt: Date.now(),
      });
    }
    const dates = item.lessonDates.slice(
      item.sessionCursor,
      item.sessionCursor + BATCH_SIZE - studentBatch.length,
    );
    for (const date of dates) {
      await ctx.db.insert("sessions", {
        classId,
        date,
        active: true,
        source: "generated",
        scheduleVersion: 1,
        hasManualOverride: false,
        startTime: item.classSnapshot.startTime,
        endTime: item.classSnapshot.endTime,
        location: item.classSnapshot.location,
        assignedStaff: item.classSnapshot.assignedStaff,
        status: "scheduled",
      });
    }
    const enrollmentCursor = item.enrollmentCursor + studentBatch.length;
    const sessionCursor = item.sessionCursor + dates.length;
    const complete =
      enrollmentCursor === item.studentIds.length &&
      sessionCursor === item.lessonDates.length;
    await ctx.db.patch(item._id, { enrollmentCursor, sessionCursor, complete });
    if (complete) await ctx.db.patch(classId, { duplicationInProgress: false });
    const completed = row.completed + Number(complete);
    await ctx.db.patch(job, {
      completed,
      revision: revision + 1,
      status: completed === row.total ? "completed" : "running",
      updatedAt: Date.now(),
    });
    if (completed !== row.total)
      await ctx.scheduler.runAfter(0, workerReference, {
        job,
        revision: revision + 1,
      });
  },
});
export const fail = internalMutation({
  args: { ...stepArgs, error: v.string() },
  handler: async (ctx, { job, revision, error }) => {
    const row = await ctx.db.get(job);
    if (row?.status === "running" && row.revision === revision)
      await ctx.db.patch(job, {
        status: "failed",
        error,
        updatedAt: Date.now(),
      });
  },
});
export const work = internalAction({
  args: stepArgs,
  handler: async (ctx, args): Promise<void> => {
    try {
      await ctx.runMutation(batchReference, args);
    } catch (error) {
      await ctx.runMutation(failureReference, {
        ...args,
        error:
          error instanceof Error
            ? error.message
            : "Copy failed. Retry to resume.",
      });
    }
  },
});
