import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  getFunctionName,
  type ApiFromModules,
  type FunctionReturnType,
} from "convex/server";
import {
  defaultRosterDate,
  isRolloverEnrollmentEligible,
  isClassOnPublicationHold,
} from "../shared/class-publication.ts";
import { isAttendanceClassEligible } from "../shared/staff-attendance.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && context.parentURL)
        for (const extension of [".ts", ".js"]) {
          const url = new URL(specifier + extension, context.parentURL);
          if (existsSync(fileURLToPath(url)))
            return nextResolve(url.href, context);
        }
      throw error;
    }
  },
});
const copies = await import("../convex/classDuplication.ts");
const classes = await import("../convex/classes.ts");
const marketing = await import("../convex/marketing.ts");
const billing = await import("../convex/billing.ts");
const absence = await import("../convex/absenceAlerts.ts");
type Row = Record<string, unknown> & {
  status?: string;
  publicationHold?: boolean;
  duplicationInProgress?: boolean;
  _id: string;
  _creationTime: number;
  table: string;
};
type CopyApi = ApiFromModules<{ copies: typeof copies }>["copies"];
type Preview = FunctionReturnType<CopyApi["preview"]>;
function fixture() {
  let rows: Row[] = [];
  let sequence = 0;
  let actor: string | null = "admin";
  let now = Date.parse("2027-01-02T12:00:00Z");
  let failTable = "";
  let scheduled: Array<{
    reference: Parameters<typeof getFunctionName>[0];
    args: unknown;
  }> = [];
  const indexes: string[] = [];
  function add(table: string, fields: Record<string, unknown>) {
    const id = `${table}:${++sequence}`;
    rows.push({ ...fields, _id: id, _creationTime: sequence, table });
    return id;
  }
  const get = (id: string) => rows.find((row) => row._id === id)!;
  const table = (name: string) => rows.filter((row) => row.table === name);
  rows.push({
    _id: "admin",
    _creationTime: 0,
    table: "users",
    roles: ["admin", "staff"],
    firstName: "Admin",
  });
  rows.push({
    _id: "member",
    _creationTime: 0,
    table: "users",
    roles: ["member"],
  });
  const source = add("seasons", {
    name: "Fall",
    startDate: "2026-09-01",
    endDate: "2026-12-31",
  });
  const target = add("seasons", {
    name: "Winter",
    startDate: "2027-01-01",
    endDate: "2027-01-31",
  });
  const classId = add("classes", {
    title: "Ballet",
    status: "published",
    weekdays: ["monday"],
    startTime: "16:00",
    endTime: "17:00",
    startDate: "2026-09-01",
    endDate: "2026-12-31",
    timezone: "America/New_York",
    assignedStaff: ["admin"],
    enrollmentMode: "standard",
    enrollmentOpen: false,
    allowTrials: true,
    underattended: true,
    capacity: 20,
    description: "Ballet description",
    location: "Studio A",
    recital: true,
    team: false,
    visibleToGroupIds: [],
    scheduleVersion: 7,
  });
  add("seasonClasses", { season: source, class: classId });
  const student = add("students", {
    status: "active",
    firstName: "A",
    lastName: "Student",
  });
  const enrollment = add("classEnrollments", {
    classId,
    student,
    status: "enrolled",
    startDate: "2026-09-01",
    endDate: "2026-12-31",
    notes: "Old notes",
    prorateTuition: true,
  });
  add("studentContacts", { student, user: "member", canManage: true });
  const inputs = {
    sourceSeasonId: source,
    destination: { seasonId: target },
    classIds: [classId],
    rosterDate: "2026-12-31",
    copyEnrollments: true,
    prorateTuition: false,
  };
  const db = {
    get: async (id: string) => get(id) ?? null,
    insert: async (name: string, fields: Record<string, unknown>) => {
      if (failTable === name) {
        failTable = "";
        throw new Error("Injected interrupted batch");
      }
      return add(name, fields);
    },
    patch: async (id: string, fields: Record<string, unknown>) => {
      assert.ok(get(id));
      Object.assign(get(id), fields);
    },
    delete: async (id: string) => {
      rows = rows.filter((row) => row._id !== id);
    },
    query(name: string) {
      const filters: Array<(row: Row) => boolean> = [];
      let descending = false;
      const range = {
        eq(field: string, value: unknown) {
          filters.push((row) => row[field] === value);
          return range;
        },
        gte(field: string, value: string) {
          filters.push((row) => String(row[field]) >= value);
          return range;
        },
        lte(field: string, value: string) {
          filters.push((row) => String(row[field]) <= value);
          return range;
        },
        lt(field: string, value: string) {
          filters.push((row) => String(row[field]) < value);
          return range;
        },
      };
      const matches = () => {
        const result = table(name).filter((row) =>
          filters.every((filter) => filter(row)),
        );
        return descending ? result.reverse() : result;
      };
      const query = {
        withIndex(index: string, callback: (q: typeof range) => unknown) {
          indexes.push(`${name}.${index}`);
          callback(range);
          return query;
        },
        order(direction: string) {
          descending = direction === "desc";
          return query;
        },
        collect: async () => matches(),
        first: async () => matches()[0] ?? null,
        take: async (count: number) => matches().slice(0, count),
        unique: async () => {
          const found = matches();
          assert.ok(found.length <= 1);
          return found[0] ?? null;
        },
      };
      return query;
    },
  };
  const ctx = {
    db,
    auth: {
      getUserIdentity: async () =>
        actor ? { subject: `${actor}|session` } : null,
    },
    storage: { getUrl: async () => "fixture" },
    scheduler: {
      runAfter: async (
        _delay: number,
        reference: Parameters<typeof getFunctionName>[0],
        args: unknown,
      ) => {
        scheduled.push({ reference, args });
        return "scheduled";
      },
    },
    runMutation: async (
      reference: Parameters<typeof getFunctionName>[0],
      args: unknown,
    ) =>
      call(
        copies[getFunctionName(reference).split(":")[1] as keyof typeof copies],
        args,
      ),
  };
  async function call<T = unknown>(
    fn: unknown,
    args: unknown = {},
  ): Promise<T> {
    const before = structuredClone(rows),
      pending = [...scheduled],
      previousNow = Date.now;
    Date.now = () => now;
    try {
      return await (
        fn as { _handler(ctx: unknown, args: unknown): Promise<T> }
      )._handler(ctx, args);
    } catch (error) {
      rows = before;
      scheduled = pending;
      throw error;
    } finally {
      Date.now = previousNow;
    }
  }
  async function preview(args: Record<string, unknown> = {}) {
    return call<Preview>(copies.preview, { ...inputs, ...args });
  }
  async function start(
    args: Record<string, unknown> = {},
    token = "test-token",
  ) {
    const review = await preview(args);
    return call<string>(copies.start, {
      ...inputs,
      ...args,
      fingerprint: review.fingerprint,
      token,
    });
  }
  async function next() {
    const scheduledStep = scheduled.shift();
    if (!scheduledStep) return false;
    await call(
      copies[
        getFunctionName(scheduledStep.reference).split(
          ":",
        )[1] as keyof typeof copies
      ],
      scheduledStep.args,
    );
    return true;
  }
  async function drain() {
    for (let i = 0; await next(); i++)
      assert.ok(i < 1000, "worker should finish");
  }
  return {
    get,
    table,
    add,
    inputs,
    source,
    target,
    classId,
    student,
    enrollment,
    call,
    preview,
    start,
    drain,
    next,
    indexes,
    setActor: (value: string | null) => {
      actor = value;
    },
    failNext: (name: string) => {
      failTable = name;
    },
    advance: () => {
      now += 180_000;
    },
    loseScheduledWork: () => {
      scheduled = [];
    },
  };
}

describe("season public keys", () => {
  const spring = {
    name: "Spring 2027",
    startDate: "2027-01-04",
    endDate: "2027-05-28",
  };

  it("accepts an optional slug in both Convex season validators", () => {
    // Calling the handler directly bypasses the argument validation on the server.
    for (const fn of [classes.adminCreateSeason, classes.adminUpdateSeason]) {
      assert.ok("exportArgs" in fn && typeof fn.exportArgs === "function");
      const validator = JSON.parse(fn.exportArgs());
      assert.deepEqual(validator.value.slug, {
        fieldType: { type: "string" },
        optional: true,
      });
    }
  });

  it("sets a duplicated season's catalog key without publishing its drafts", async () => {
    const f = fixture();
    f.get(f.source).slug = "fall-26";
    const job = await f.start({ destination: spring });
    await f.drain();
    const season = String(f.get(job).destinationSeason);
    assert.equal(f.get(season).slug, undefined);
    await f.call(classes.adminUpdateSeason, {
      season,
      ...spring,
      slug: "spring-27",
    });
    assert.deepEqual(
      await f.call(marketing.listClasses, { seasonSlug: "spring-27" }),
      {
        season: { ...spring, key: "spring-27" },
        classes: [],
      },
    );
    assert.equal(f.get(f.source).slug, "fall-26");
  });

  it("normalizes keys, rejects conflicts and invalid keys, and permits clearing", async () => {
    const f = fixture();
    const season = await f.call<string>(classes.adminCreateSeason, {
      ...spring,
      slug: " Spring-27 ",
    });
    assert.equal(f.get(season).slug, "spring-27");
    await f.call(classes.adminUpdateSeason, {
      ...spring,
      season,
      slug: "spring-27",
    });
    await f.call(classes.adminUpdateSeason, { ...spring, season });
    assert.equal(f.get(season).slug, "spring-27");
    for (const slug of ["SPRING-27", "spring--27"]) {
      await assert.rejects(
        f.call(classes.adminCreateSeason, { ...spring, slug }),
        /public key/i,
      );
      await assert.rejects(
        f.call(classes.adminUpdateSeason, {
          ...spring,
          season: f.target,
          slug,
        }),
        /public key/i,
      );
    }
    await f.call(classes.adminUpdateSeason, { ...spring, season, slug: "" });
    assert.equal(f.get(season).slug, undefined);
    assert.equal(
      await f.call(marketing.listClasses, { seasonSlug: "spring-27" }),
      null,
    );
    assert.ok(f.indexes.includes("seasons.bySlug"));
  });
});

describe("season duplication", () => {
  it("clamps roster defaults and respects inclusive active regular enrollment boundaries", () => {
    assert.equal(
      defaultRosterDate("2027-01-01", "2026-09-01", "2026-12-31"),
      "2026-12-31",
    );
    assert.equal(
      defaultRosterDate("2026-01-01", "2026-09-01", "2026-12-31"),
      "2026-09-01",
    );
    assert.equal(
      defaultRosterDate("2026-10-01", "2026-09-01", "2026-12-31"),
      "2026-10-01",
    );
    for (const status of ["pending", "waitlisted", "dropped", "declined"])
      assert.equal(
        isRolloverEnrollmentEligible({ status }, "active", {}, "2026-12-31"),
        false,
      );
    assert.equal(
      isRolloverEnrollmentEligible(
        { status: "enrolled" },
        "active",
        { endDate: "2026-12-31" },
        "2026-12-31",
      ),
      true,
    );
    assert.equal(
      isRolloverEnrollmentEligible(
        { status: "enrolled" },
        "inactive",
        {},
        "2026-12-31",
      ),
      false,
    );
    assert.equal(
      isRolloverEnrollmentEligible(
        { status: "enrolled" },
        "active",
        { endDate: "2026-12-30" },
        "2026-12-31",
      ),
      false,
    );
  });
  it("requires backend admin authorization for every public endpoint", async () => {
    const f = fixture();
    for (const actor of ["member", null]) {
      f.setActor(actor);
      for (const fn of [
        copies.options,
        copies.preview,
        copies.start,
        copies.progress,
        copies.retry,
      ])
        await assert.rejects(f.call(fn, f.inputs), /Admin|current user/);
    }
    assert.equal(f.table("classDuplicationJobs").length, 0);
  });
  it("validates seasons, dates, selections, and explicit tuition treatment without writes", async () => {
    const f = fixture();
    for (const args of [
      { rosterDate: "2026-02-30" },
      { rosterDate: "2027-01-01" },
      { classIds: [] },
      { classIds: ["missing"] },
      { prorateTuition: undefined },
      { destination: { seasonId: f.source } },
      {
        destination: {
          name: "",
          startDate: "2027-01-01",
          endDate: "2027-02-01",
        },
      },
      {
        destination: {
          name: "Next",
          startDate: "2027-02-01",
          endDate: "2027-01-01",
        },
      },
    ])
      await assert.rejects(f.preview(args));
    assert.equal(f.table("seasons").length, 2);
    assert.equal(f.table("classDuplicationJobs").length, 0);
  });
  it("deduplicates students, excludes ineligible enrollments and includes open boundaries", async () => {
    const f = fixture();
    f.add("classEnrollments", {
      classId: f.classId,
      student: f.student,
      status: "enrolled",
    });
    for (const status of ["pending", "waitlisted", "dropped", "declined"]) {
      const student = f.add("students", { status: "active" });
      f.add("classEnrollments", { classId: f.classId, student, status });
    }
    const inactive = f.add("students", { status: "inactive" });
    f.add("classEnrollments", {
      classId: f.classId,
      student: inactive,
      status: "enrolled",
    });
    const future = f.add("students", { status: "active" });
    f.add("classEnrollments", {
      classId: f.classId,
      student: future,
      status: "enrolled",
      startDate: "2027-01-01",
    });
    assert.equal((await f.preview()).classes[0].enrollments, 1);
  });
  it("copies allowed settings and fresh lessons, skips holidays, and preserves source data", async () => {
    const f = fixture();
    const before = structuredClone(f.get(f.classId));
    f.add("holidays", {
      name: "Holiday",
      startDate: "2027-01-18",
      endDate: "2027-01-18",
    });
    f.add("sessions", {
      classId: f.classId,
      date: "2026-12-21",
      status: "cancelled",
      source: "manual",
    });
    const job = await f.start();
    await f.drain();
    assert.equal(f.get(job).status, "completed");
    const copy = f.table("classes").find((row) => row._id !== f.classId)!;
    assert.equal(copy.title, before.title);
    assert.deepEqual(copy.assignedStaff, before.assignedStaff);
    assert.equal(copy.enrollmentOpen, false);
    assert.equal(copy.startDate, "2027-01-01");
    assert.equal(copy.endDate, "2027-01-31");
    assert.equal(copy.status, "draft");
    assert.equal(copy.publicationHold, true);
    assert.equal(copy.duplicationInProgress, false);
    assert.equal(copy.underattended, false);
    assert.equal(copy.scheduleVersion, 1);
    assert.deepEqual(
      f
        .table("sessions")
        .filter((row) => row.classId === copy._id)
        .map((row) => row.date),
      ["2027-01-04", "2027-01-11", "2027-01-25"],
    );
    const enrollment = f
      .table("classEnrollments")
      .find((row) => row.classId === copy._id)!;
    assert.equal(enrollment.startDate, copy.startDate);
    assert.equal(enrollment.endDate, copy.endDate);
    assert.equal(enrollment.notes, undefined);
    assert.equal(enrollment.requestedBy, "admin");
    assert.equal(enrollment.prorateTuition, false);
    assert.deepEqual(f.get(f.classId), before);
    assert.equal(f.table("attendanceRecords").length, 0);
    assert.equal(f.table("notifications").length, 0);
    assert.ok(f.indexes.includes("classEnrollments.byClass"));
    assert.ok(f.indexes.includes("seasonClasses.bySeason"));
  });
  it("copies per-session configuration and incomplete schedules without inventing signups", async () => {
    const f = fixture();
    Object.assign(f.get(f.classId), {
      enrollmentMode: "per_session",
      perSessionPriceCents: 2500,
      endTime: undefined,
    });
    const review = await f.preview();
    assert.equal(review.classes[0].lessons, 0);
    assert.equal(review.classes[0].enrollments, 0);
    assert.equal(review.classes[0].warnings.length, 2);
    await f.start();
    await f.drain();
    assert.equal(f.table("classSessionSignups").length, 0);
    assert.equal(f.table("sessions").length, 0);
    assert.equal(f.table("classes")[1].perSessionPriceCents, 2500);
  });
  it("supports classes-only copying and an explicit prorated enrollment choice", async () => {
    const f = fixture();
    await f.start({ copyEnrollments: false, prorateTuition: undefined });
    await f.drain();
    assert.equal(f.table("classEnrollments").length, 1);
    const g = fixture();
    await g.start({ prorateTuition: true });
    await g.drain();
    assert.equal(g.table("classEnrollments")[1].prorateTuition, true);
  });
  it("rejects stale reviews including changed student eligibility, holidays, and season dates", async () => {
    for (const change of ["student", "holiday", "destination", "class"]) {
      const f = fixture();
      const review = await f.preview();
      if (change === "student") f.get(f.student).status = "inactive";
      if (change === "holiday")
        f.add("holidays", { startDate: "2027-01-04", endDate: "2027-01-04" });
      if (change === "destination") f.get(f.target).endDate = "2027-02-28";
      if (change === "class") f.get(f.classId).startTime = "15:30";
      await assert.rejects(
        f.call(copies.start, {
          ...f.inputs,
          token: "stale",
          fingerprint: review.fingerprint,
        }),
        /Refresh the review/,
      );
      assert.equal(f.table("classDuplicationJobs").length, 0);
    }
  });
  it("creates a new season only on confirmation and replays a request idempotently", async () => {
    const f = fixture();
    const inputs = {
      ...f.inputs,
      destination: {
        name: "Spring",
        startDate: "2027-04-01",
        endDate: "2027-05-01",
      },
    };
    const review = await f.preview(inputs);
    assert.equal(f.table("seasons").length, 2);
    const args = {
      ...inputs,
      fingerprint: review.fingerprint,
      token: "new-season",
    };
    const first = await f.call(copies.start, args);
    assert.equal(await f.call(copies.start, args), first);
    await assert.rejects(
      f.call(copies.start, { ...args, token: "other-admin-tab" }),
      /Refresh the review/,
    );
    assert.ok(
      (await f.preview(inputs)).warnings.some((warning) =>
        warning.includes("already exists"),
      ),
    );
    await f.drain();
    assert.equal(f.table("seasons").length, 3);
    assert.equal(f.table("classes").length, 2);
    await assert.rejects(
      f.call(copies.start, { ...args, copyEnrollments: false }),
      /already used/,
    );
  });
  it("reserves source/destination pairs and preserves unrelated matching classes", async () => {
    const f = fixture();
    const unrelated = f.add("classes", {
      title: "Ballet",
      status: "published",
    });
    f.add("seasonClasses", { class: unrelated, season: f.target });
    const review = await f.preview();
    assert.ok(
      review.classes[0].warnings.some((value) =>
        value.includes("separate class"),
      ),
    );
    const args = {
      ...f.inputs,
      fingerprint: review.fingerprint,
      token: "first",
    };
    await f.call(copies.start, args);
    await assert.rejects(
      f.call(copies.start, { ...args, token: "second" }),
      /already been selected/,
    );
    await f.drain();
    assert.equal(f.get(unrelated).status, "published");
    assert.equal(f.table("classes").length, 3);
    const options = await f.call<FunctionReturnType<CopyApi["options"]>>(
      copies.options,
      { sourceSeasonId: f.source, destinationSeasonId: f.target },
    );
    assert.ok(options.classes[0].copiedClassId);
    assert.ok(options.classes[0].jobId);
  });
  it("checkpoints bounded batches for 100 students and rejects edits before completion", async () => {
    const f = fixture();
    for (let i = 1; i < 100; i++) {
      const student = f.add("students", { status: "active" });
      f.add("classEnrollments", {
        classId: f.classId,
        student,
        status: "enrolled",
      });
    }
    const job = await f.start();
    await f.next();
    const copy = f.table("classes")[1];
    assert.equal(copy.duplicationInProgress, true);
    assert.equal(f.get(job).completed, 0);
    await assert.rejects(
      f.call(classes.adminSetClassEnrollmentOpen, {
        classId: copy._id,
        enrollmentOpen: true,
      }),
      /still being copied/,
    );
    await assert.rejects(
      f.call(classes.adminEnrollStudentInClass, {
        classId: copy._id,
        student: f.student,
        status: "enrolled",
        prorateTuition: false,
        startDate: "2027-01-01",
      }),
      /still being copied/,
    );
    await f.drain();
    assert.equal(f.get(job).completed, 1);
    assert.equal(
      f.table("classEnrollments").filter((row) => row.classId === copy._id)
        .length,
      100,
    );
    assert.equal(f.table("sessions").length, 4);
    await f.call(copies.processBatch, { job, revision: 0 });
    assert.equal(f.table("sessions").length, 4);
  });
  it("rolls back interrupted batches, reports failure, and resumes without duplicate records", async () => {
    const f = fixture();
    const job = await f.start();
    f.failNext("sessions");
    await f.next();
    assert.equal(f.get(job).status, "failed");
    assert.equal(f.table("classes").length, 1);
    assert.equal(f.table("classEnrollments").length, 1);
    await f.call(copies.retry, { job });
    await f.drain();
    assert.equal(f.get(job).status, "completed");
    assert.equal(f.table("classes").length, 2);
    await f.call(copies.retry, { job });
    assert.equal(f.table("classes").length, 2);
  });
  it("recovers lost scheduling while rejecting immediate and stale retries", async () => {
    const f = fixture();
    const job = await f.start();
    f.loseScheduledWork();
    await assert.rejects(f.call(copies.retry, { job }), /still running/);
    f.advance();
    await f.call(copies.retry, { job });
    await f.call(copies.processBatch, { job, revision: 0 });
    assert.equal(f.table("classes").length, 1);
    await f.drain();
    assert.equal(f.get(job).status, "completed");
  });
  it("skips held lessons during the evening incomplete-attendance reminder sweep", async () => {
    const f = fixture();
    await f.start();
    await f.drain();
    const result = await f.call(classes.sendIncompleteAttendanceReminders, {
      now: Date.parse("2027-01-05T02:00:00Z"), // Monday, 9 PM in New York
    });
    assert.deepEqual(result, { skipped: false, notificationCount: 0 });
    assert.equal(f.table("notifications").length, 0);
  });
  it("keeps copies out of family, billing, operational attendance and absence alerts until publication", async () => {
    const f = fixture();
    await f.start();
    await f.drain();
    const copy = f.table("classes")[1];
    f.setActor("member");
    const family = await f.call<Array<{ classes: unknown[] }>>(
      classes.listMyStudents,
    );
    assert.equal(family[0].classes.length, 1);
    const student = await f.call<{ enrollments: unknown[] }>(
      classes.getMyStudent,
      { student: f.student },
    );
    assert.equal(student.enrollments.length, 1);
    f.setActor("admin");
    assert.deepEqual(
      await f.call(billing.adminWeeklyClassMinutes, { asOfDate: "2027-01-04" }),
      [],
    );
    assert.deepEqual(
      await f.call(classes.adminListSessionsByDate, { date: "2027-01-04" }),
      [],
    );
    assert.equal(isAttendanceClassEligible(copy), false);
    const session = f.table("sessions")[0];
    await assert.rejects(
      f.call(classes.markAttendance, {
        session: session._id,
        student: f.student,
        status: "absent",
      }),
      /Publish/,
    );
    await f.call(absence.checkWeeklyAbsences, {
      now: Date.parse("2027-02-01T12:00:00Z"),
    });
    assert.equal(f.table("notifications").length, 0);
    await f.call(classes.adminUpdateClass, {
      classId: copy._id,
      seasonId: f.target,
      title: "Ballet",
      status: "published",
      enrollmentMode: "standard",
      weekdays: ["monday"],
      startDate: "2027-01-01",
      endDate: "2027-01-31",
      startTime: "16:00",
      endTime: "17:00",
    });
    assert.equal(f.get(copy._id).publicationHold, false);
    assert.deepEqual(
      await f.call(billing.adminWeeklyClassMinutes, { asOfDate: "2027-01-04" }),
      [{ studentId: f.student, weeklyMinutes: 60 }],
    );
    f.setActor("member");
    const released = await f.call<Array<{ classes: unknown[] }>>(
      classes.listMyStudents,
    );
    assert.equal(released[0].classes.length, 2);
  });
  it("resumes a later failed batch while preserving committed classes and enrollments", async () => {
    const f = fixture();
    for (let i = 1; i < 100; i++) {
      const student = f.add("students", { status: "active" });
      f.add("classEnrollments", {
        classId: f.classId,
        student,
        status: "enrolled",
      });
    }
    const second = f.add("classes", { ...f.get(f.classId), title: "Jazz" });
    f.add("seasonClasses", { season: f.source, class: second });
    const job = await f.start({ classIds: [f.classId, second] });
    await f.next();
    const firstCopy = f
      .table("classes")
      .find((row) => row.duplicationJob === job)!;
    assert.equal(
      f.table("classEnrollments").filter((row) => row.classId === firstCopy._id)
        .length,
      100,
    );
    f.failNext("sessions");
    await f.next();
    assert.equal(f.get(job).status, "failed");
    assert.equal(f.get(firstCopy._id).duplicationInProgress, true);
    await f.call(copies.retry, { job });
    await f.drain();
    assert.equal(f.get(job).completed, 2);
    assert.equal(
      f.table("classEnrollments").filter((row) => row.classId === firstCopy._id)
        .length,
      100,
    );
    assert.equal(
      f.table("sessions").filter((row) => row.classId === firstCopy._id).length,
      4,
    );
    assert.equal(
      f.table("classes").filter((row) => row.duplicationJob === job).length,
      2,
    );
  });
  it("blocks deletion of a destination with unfinished work and pauses if its dates change", async () => {
    const f = fixture();
    const job = await f.start();
    await assert.rejects(
      f.call(classes.adminDeleteSeason, { season: f.target }),
      /Finish the duplication/,
    );
    f.get(f.target).endDate = "2027-02-28";
    await f.drain();
    assert.equal(f.get(job).status, "failed");
    assert.equal(f.table("classes").length, 1);
    f.get(f.target).endDate = "2027-01-31";
    await f.call(copies.retry, { job });
    await f.drain();
    assert.equal(f.get(job).status, "completed");
  });
  it("excludes newly prepared per-session signups from billing while a copy is held", async () => {
    const f = fixture();
    Object.assign(f.get(f.classId), {
      enrollmentMode: "per_session",
      perSessionPriceCents: 2500,
    });
    await f.start();
    await f.drain();
    const copy = f.table("classes")[1];
    const session = f.table("sessions")[0];
    f.add("classSessionSignups", {
      classId: copy._id,
      session: session._id,
      student: f.student,
      status: "enrolled",
      unitPriceCents: 2500,
    });
    assert.deepEqual(
      await f.call(billing.adminPeriodPerSessionCharges, {
        periodStart: "2027-01-01",
        periodEnd: "2027-01-31",
      }),
      [],
    );
    copy.publicationHold = false;
    copy.status = "published";
    const charges = await f.call<unknown[]>(
      billing.adminPeriodPerSessionCharges,
      { periodStart: "2027-01-01", periodEnd: "2027-01-31" },
    );
    assert.equal(charges.length, 1);
  });
  it("preserves the existing behavior of ordinary draft classes", async () => {
    const f = fixture();
    f.get(f.classId).status = "draft";
    assert.equal(isClassOnPublicationHold(f.get(f.classId)), false);
    assert.equal(isAttendanceClassEligible(f.get(f.classId)), true);
    assert.deepEqual(
      await f.call(billing.adminWeeklyClassMinutes, { asOfDate: "2026-12-31" }),
      [{ studentId: f.student, weeklyMinutes: 60 }],
    );
  });
});
