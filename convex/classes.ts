import { assertClassCopyComplete, isClassOnPublicationHold } from "../shared/class-publication";
import { ConvexError, v } from "convex/values";
import { validateBuddySheetFile } from "../shared/buddy-sheets";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalMutation,
  mutation,
  type MutationCtx,
  query,
  type QueryCtx,
} from "./_generated/server";
import {
  compareClassesBySchedule,
  compareRowsByClassSchedule,
} from "./lib/classSorting";
import { calculateAgeOnDate, classMatchesAge } from "./lib/age";
import {
  isDateBetween,
  syncAllGeneratedSessions,
  syncGeneratedSessionsForClass,
  todayValue,
} from "./lib/scheduling";
import {
  hasUserRole,
  highestUserRole,
  normalizeUserRoles,
  resolveUserRoles,
  type UserRole,
} from "./lib/roles";
import {
  resolveEnrollmentStatusDates,
  validateEnrollmentDates,
} from "./lib/enrollmentValidation";
import {
  requiresStudentStatusConfirmation,
  studentEnrollmentCleanup,
} from "../shared/student-status";
import {
  assertClassModeChangeAllowed,
  isActiveSessionSignup,
  occupiesSessionCapacity,
  planSessionSignupSync,
  resolvedClassEnrollmentMode,
  validateClassEnrollmentConfig,
  type SessionSignupStatus,
} from "../shared/per-session-signup";
import {
  buildPerSessionSignupEvent,
  getSessionSelectionChange,
} from "../shared/activity-log";
import {
  classVisibleToStudentGroup,
  studentSelfServiceEnrollmentAllowed,
} from "../shared/class-enrollment-policy";
import { resolvedClassEnrollmentOpen } from "../shared/class-enrollment-selection";
import { buildEnrollmentDeclinedEvent } from "../shared/enrollment-activity";
import {
  calculateEnrollmentEstimate,
  validateSpecificEnrollmentDateRange,
} from "../shared/class-enrollment-estimate";
import { matchTuitionTier } from "../shared/tuition-pricing";
import {
  canEditEnrollmentTuitionTreatment,
  enrollmentTuitionTreatmentPatch,
} from "../shared/enrollment-tuition-treatment";
import { classWeeklyMinutes } from "./lib/billing/weeklyClassHours";
import { recordActivityEvent } from "./lib/activityLog";
import { ensureDefaultHouseholdBilling } from "./lib/householdBilling";
import { isWorkforceAccount } from "../shared/account-invitations";
import {
  isValidCatalogSlug,
  normalizeCatalogSlug,
} from "../shared/marketing-class-catalog";
import {
  createNotifications,
  createAdminNotifications,
  createStudentManagerNotifications,
} from "./lib/notifications";
import { getCurrentUser, getCurrentUserOrThrow } from "./users";
import {
  enrollmentOutcomeNotification,
  incompleteAttendanceNotification,
  pendingEnrollmentNotification,
  type EnrollmentOutcome,
} from "../shared/notifications";
import {
  classMatchesWeekday,
  type ClassWeekday,
} from "../shared/class-weekday-filter";
import {
  classMatchesRosterFilters,
  isPrintRosterEnrollment,
  isPrintRosterSessionSignup,
  isPrintRosterTrial,
} from "../shared/class-roster-printing";
import {
  resolveAccountStatus,
  shouldSkipSharedStudentOnInactivation,
  type AccountStatus,
} from "../shared/account-status";
import {
  attendanceReminderRecipientIds,
  canViewStaffAttendanceSession,
  compareAttendanceSessionsByOccurrence,
  countRosterAttendance,
  isAttendanceEnrollmentExpectedOnDate,
  isAttendanceClassEligible,
  isIncompleteAttendanceReminderEligible,
  isWeekdayIncompleteAttendanceSweepTime,
  matchesStaffAttendanceMode,
  zonedDateTimeParts,
} from "../shared/staff-attendance";

const roleValidator = v.union(
  v.literal("admin"),
  v.literal("staff"),
  v.literal("member"),
);

const rolesValidator = v.array(roleValidator);

const accountStatusValidator = v.union(
  v.literal("active"),
  v.literal("inactive"),
);

const classStatusValidator = v.union(
  v.literal("draft"),
  v.literal("published"),
  v.literal("archived"),
);

const enrollmentStatusValidator = v.union(
  v.literal("pending"),
  v.literal("enrolled"),
  v.literal("waitlisted"),
  v.literal("dropped"),
  v.literal("declined"),
);

const birthdayMonthValidator = v.number();
const birthdayYearValidator = v.number();

const pendingEnrollmentActionValidator = v.union(
  v.literal("enroll"),
  v.literal("waitlist"),
  v.literal("decline"),
  v.literal("delete"),
);

function isActiveClassEnrollmentStatus(
  status: Doc<"classEnrollments">["status"],
) {
  return (
    status === "pending" || status === "enrolled" || status === "waitlisted"
  );
}

const classEnrollmentModeValidator = v.union(
  v.literal("standard"),
  v.literal("per_session"),
);

const sessionSignupStatusValidator = v.union(
  v.literal("pending"),
  v.literal("enrolled"),
  v.literal("waitlisted"),
  v.literal("cancelled"),
);

const sessionStatusValidator = v.union(
  v.literal("scheduled"),
  v.literal("cancelled"),
  v.literal("completed"),
);

const attendanceStatusValidator = v.union(
  v.literal("present"),
  v.literal("absent"),
  v.literal("late"),
  v.literal("excused"),
);

const attendanceReasonValidator = v.union(
  v.literal("sick"),
  v.literal("injured"),
  v.literal("homework"),
  v.literal("vacation"),
  v.literal("school-event"),
  v.literal("no-ride"),
);

async function notifyAdminsOfPendingEnrollment(
  ctx: MutationCtx,
  {
    enrollmentId,
    requestedBy,
    student,
    classItem,
  }: {
    enrollmentId: Id<"classEnrollments">;
    requestedBy?: Id<"users">;
    student: Doc<"students">;
    classItem: Doc<"classes">;
  },
) {
  await createAdminNotifications(
    ctx,
    pendingEnrollmentNotification({
      enrollmentId,
      requestedBy,
      studentName: studentDisplayName(student),
      className: classItem.title,
      classId: classItem._id,
      studentId: student._id,
    }),
    requestedBy,
  );
}

async function notifyStudentManagersOfEnrollmentOutcome(
  ctx: MutationCtx,
  {
    enrollmentId,
    actorUserId,
    outcome,
    student,
    classItem,
  }: {
    enrollmentId: Id<"classEnrollments">;
    actorUserId: Id<"users">;
    outcome: EnrollmentOutcome;
    student: Doc<"students">;
    classItem: Doc<"classes">;
  },
) {
  await createStudentManagerNotifications(
    ctx,
    student._id,
    enrollmentOutcomeNotification({
      enrollmentId,
      actorUserId,
      outcome,
      studentName: studentDisplayName(student),
      className: classItem.title,
      classId: classItem._id,
      studentId: student._id,
    }),
    actorUserId,
  );
}

async function cleanupStudentForInactiveStatus(
  ctx: MutationCtx,
  {
    actorUserId,
    student,
  }: {
    actorUserId: Id<"users">;
    student: Doc<"students">;
  },
) {
  const today = todayValue();
  const enrollments = await ctx.db
    .query("classEnrollments")
    .withIndex("byStudent", (q) => q.eq("student", student._id))
    .collect();
  for (const enrollment of enrollments) {
    const cleanup = studentEnrollmentCleanup(enrollment, today);
    if (cleanup.action === "delete") {
      const classItem = await ctx.db.get(enrollment.classId);
      if (enrollment.status === "pending" && classItem) {
        await notifyStudentManagersOfEnrollmentOutcome(ctx, {
          enrollmentId: enrollment._id,
          actorUserId,
          outcome: "rejected",
          student,
          classItem,
        });
      }
      await ctx.db.delete(enrollment._id);
    } else if (cleanup.action === "drop") {
      await ctx.db.patch(enrollment._id, {
        status: "dropped",
        startDate: cleanup.startDate,
        endDate: cleanup.endDate,
        updatedAt: Date.now(),
      });
    }
  }

  const sessionSignups = await ctx.db
    .query("classSessionSignups")
    .withIndex("byStudent", (q) => q.eq("student", student._id))
    .collect();
  await Promise.all(
    sessionSignups
      .filter((signup) => signup.status !== "cancelled")
      .map((signup) =>
        ctx.db.patch(signup._id, {
          status: "cancelled",
          updatedAt: Date.now(),
        }),
      ),
  );
}

async function resolveAccountStatusCascade(
  ctx: DbCtx,
  userId: Id<"users">,
  status: AccountStatus,
) {
  const account = await ctx.db.get(userId);
  if (!account) throw new Error("Account not found.");

  const membership = await ctx.db
    .query("householdMembers")
    .withIndex("byUser", (q) => q.eq("userId", userId))
    .first();
  const household = membership
    ? await ctx.db.get(membership.householdId)
    : null;
  const householdMemberships = membership
    ? await ctx.db
        .query("householdMembers")
        .withIndex("byHousehold", (q) =>
          q.eq("householdId", membership.householdId),
        )
        .collect()
    : [];
  const targetAccountIds = new Set<Id<"users">>(
    membership ? householdMemberships.map((item) => item.userId) : [userId],
  );
  const targetAccounts = (
    await Promise.all([...targetAccountIds].map((id) => ctx.db.get(id)))
  ).filter((item): item is Doc<"users"> => Boolean(item));

  const targetContacts = (
    await Promise.all(
      [...targetAccountIds].map((id) =>
        ctx.db
          .query("studentContacts")
          .withIndex("byUser", (q) => q.eq("user", id))
          .collect(),
      ),
    )
  ).flat();
  const studentIds = [...new Set(targetContacts.map((item) => item.student))];
  const students = (
    await Promise.all(studentIds.map((id) => ctx.db.get(id)))
  ).filter((item): item is Doc<"students"> => Boolean(item));

  const skippedSharedStudentIds: Id<"students">[] = [];
  const affectedStudents: Doc<"students">[] = [];
  for (const student of students) {
    if (status === "active") {
      if (student.status !== "active") affectedStudents.push(student);
      continue;
    }
    if (student.status === "inactive") continue;

    const contacts = await ctx.db
      .query("studentContacts")
      .withIndex("byStudent", (q) => q.eq("student", student._id))
      .collect();
    const connectedAccountIds = contacts
      .map((contact) => contact.user)
      .filter((id): id is Id<"users"> => Boolean(id));
    const connectedAccounts = (
      await Promise.all(connectedAccountIds.map((id) => ctx.db.get(id)))
    ).filter((item): item is Doc<"users"> => Boolean(item));
    const statuses = new Map(
      connectedAccounts.map((item) => [item._id, item.status] as const),
    );
    if (
      shouldSkipSharedStudentOnInactivation({
        targetAccountIds,
        connectedAccountIds,
        accountStatuses: statuses,
      })
    ) {
      skippedSharedStudentIds.push(student._id);
    } else {
      affectedStudents.push(student);
    }
  }

  return {
    account,
    household,
    targetAccounts,
    affectedAccountIds: targetAccounts
      .filter((item) => resolveAccountStatus(item.status) !== status)
      .map((item) => item._id),
    affectedStudents,
    skippedSharedStudentIds,
  };
}

async function applyAccountStatusCascade(
  ctx: MutationCtx,
  {
    actor,
    userId,
    status,
  }: {
    actor: Doc<"users">;
    userId: Id<"users">;
    status: AccountStatus;
  },
) {
  const impact = await resolveAccountStatusCascade(ctx, userId, status);

  await Promise.all(
    impact.affectedAccountIds.map((id) => ctx.db.patch(id, { status })),
  );
  for (const student of impact.affectedStudents) {
    if (status === "inactive") {
      await cleanupStudentForInactiveStatus(ctx, {
        actorUserId: actor._id,
        student,
      });
    }
    await ctx.db.patch(student._id, { status });
  }

  const targetId = impact.household?._id ?? userId;
  await recordActivityEvent(ctx, {
    entityType: impact.household ? "household" : "user",
    entityId: targetId,
    actorId: actor._id,
    eventType: "account_status_cascade",
    summary: `Marked ${impact.household?.name || "an account and its connected students"} ${status}.`,
    metadata: {
      status,
      householdId: impact.household?._id,
      accountId: userId,
      affectedAccountIds: impact.affectedAccountIds,
      affectedStudentIds: impact.affectedStudents.map((student) => student._id),
      skippedSharedStudentIds: impact.skippedSharedStudentIds,
    },
  });

  return {
    status,
    householdId: impact.household?._id,
    householdName: impact.household?.name,
    affectedAccountIds: impact.affectedAccountIds,
    affectedStudentIds: impact.affectedStudents.map((student) => student._id),
    skippedSharedStudentIds: impact.skippedSharedStudentIds,
    skippedSharedStudentCount: impact.skippedSharedStudentIds.length,
  };
}

const weekdayValidator = v.union(
  v.literal("sunday"),
  v.literal("monday"),
  v.literal("tuesday"),
  v.literal("wednesday"),
  v.literal("thursday"),
  v.literal("friday"),
  v.literal("saturday"),
);

const sessionSourceValidator = v.union(
  v.literal("generated"),
  v.literal("manual"),
);

const studentStatusValidator = v.union(
  v.literal("active"),
  v.literal("inactive"),
  v.literal("archived"),
);

const studentGenderValidator = v.union(
  v.literal(""),
  v.literal("Female"),
  v.literal("Male"),
);

const classSessionSelectionValidator = v.object({
  classId: v.id("classes"),
  sessionIds: v.array(v.id("sessions")),
});

type DbCtx = QueryCtx | MutationCtx;

function isAdmin(user: Doc<"users"> | null) {
  return hasUserRole(user, "admin");
}

function isStaff(user: Doc<"users"> | null) {
  return hasUserRole(user, "staff");
}

async function canManageStudent(
  ctx: DbCtx,
  user: Doc<"users">,
  student: Id<"students">,
) {
  if (isAdmin(user)) {
    return true;
  }

  const contacts = await ctx.db
    .query("studentContacts")
    .withIndex("byUser", (q) => q.eq("user", user._id))
    .collect();

  return contacts.some(
    (contact) => contact.student === student && contact.canManage,
  );
}

function studentDisplayName(student: Doc<"students">) {
  return (
    student.preferredName || `${student.firstName} ${student.lastName}`.trim()
  );
}

function accountDisplayName(user: Doc<"users">) {
  const email = Array.isArray(user.email) ? user.email[0] : user.email;
  return (
    [user.firstName, user.lastName].filter(Boolean).join(" ") ||
    user.name ||
    email ||
    "Account"
  );
}

function parseBirthdayMonthDay(dateOfBirth?: string) {
  const match = dateOfBirth?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    return null;
  }

  const birthYear = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (
    !Number.isInteger(birthYear) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return null;
  }

  return { birthYear, month, day };
}

function birthdayDateForYear(year: number, month: number, day: number) {
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const observedDay = Math.min(day, daysInMonth);
  return `${year}-${String(month).padStart(2, "0")}-${String(observedDay).padStart(2, "0")}`;
}

export const listStudentBirthdays = query({
  args: {
    year: birthdayYearValidator,
    month: birthdayMonthValidator,
  },
  handler: async (ctx, { year, month }) => {
    await getCurrentUserOrThrow(ctx);

    if (
      !Number.isInteger(year) ||
      year < 1900 ||
      year > 2200 ||
      !Number.isInteger(month) ||
      month < 1 ||
      month > 12
    ) {
      throw new Error("Invalid birthday month.");
    }

    const students = await ctx.db.query("students").collect();
    const rows = await Promise.all(
      students
        .filter((student) => (student.status ?? "active") === "active")
        .map(async (student) => {
          const birthday = parseBirthdayMonthDay(student.dateOfBirth);
          if (!birthday || birthday.month !== month) {
            return null;
          }

          return {
            studentId: student._id,
            name: studentDisplayName(student),
            firstName: student.firstName,
            lastName: student.lastName,
            dateOfBirth: student.dateOfBirth,
            birthYear: birthday.birthYear,
            birthdayDay: birthday.day,
            birthdayDate: birthdayDateForYear(year, month, birthday.day),
            photoUrl: student.photo
              ? await ctx.storage.getUrl(student.photo)
              : null,
          };
        }),
    );

    return rows
      .filter((row) => row !== null)
      .sort((a, b) => {
        if (a.birthdayDay !== b.birthdayDay) {
          return a.birthdayDay - b.birthdayDay;
        }
        return a.name.localeCompare(b.name);
      });
  },
});

async function getStudentPerSessionClasses(
  ctx: DbCtx,
  student: Id<"students">,
) {
  const studentDoc = await ctx.db.get(student);
  const studentGroup = studentDoc?.groupId
    ? await ctx.db.get(studentDoc.groupId)
    : null;
  const signups = (
    await ctx.db
      .query("classSessionSignups")
      .withIndex("byStudent", (q) => q.eq("student", student))
      .collect()
  ).filter((signup) => isActiveSessionSignup(signup.status));
  const signupsByClass = new Map<Id<"classes">, Doc<"classSessionSignups">[]>();
  for (const signup of signups) {
    const rows = signupsByClass.get(signup.classId) || [];
    rows.push(signup);
    signupsByClass.set(signup.classId, rows);
  }

  const rows = await Promise.all(
    [...signupsByClass.entries()].map(async ([classId, classSignups]) => {
      const classItem = await ctx.db.get(classId);
      if (
        !classItem ||
        isClassOnPublicationHold(classItem) ||
        resolvedClassEnrollmentMode(classItem.enrollmentMode) !== "per_session"
      ) {
        return null;
      }
      const sessions = await ctx.db
        .query("sessions")
        .withIndex("byClass", (q) => q.eq("classId", classId))
        .collect();
      const sessionsById = new Map(
        sessions.map((session) => [session._id, session]),
      );
      const selectedSessions = classSignups
        .map((signup) => ({
          signup,
          session: sessionsById.get(signup.session) || null,
        }))
        .filter(
          (
            row,
          ): row is {
            signup: Doc<"classSessionSignups">;
            session: Doc<"sessions">;
          } => row.session !== null,
        )
        .sort(
          (left, right) =>
            left.session.date.localeCompare(right.session.date) ||
            (left.session.startTime || "").localeCompare(
              right.session.startTime || "",
            ),
        );
      const today = todayValue(classItem.timezone);
      const availableSessions =
        classItem.status === "published"
          ? sessions
              .filter(
                (session) =>
                  session.active &&
                  session.status !== "cancelled" &&
                  session.date >= today,
              )
              .sort(
                (left, right) =>
                  left.date.localeCompare(right.date) ||
                  (left.startTime || "").localeCompare(right.startTime || ""),
              )
          : [];

      return {
        classItem,
        selectedSessions,
        availableSessions,
        canSelfManage: studentSelfServiceEnrollmentAllowed(studentGroup),
      };
    }),
  );

  return rows
    .filter((row) => row !== null)
    .sort((left, right) =>
      compareClassesBySchedule(left.classItem, right.classItem),
    );
}

async function getStudentEnrollmentGroup(
  ctx: DbCtx,
  studentDoc: Pick<Doc<"students">, "groupId">,
) {
  return studentDoc.groupId ? await ctx.db.get(studentDoc.groupId) : null;
}

async function assertStudentSelfServiceEnrollmentAllowed(
  ctx: DbCtx,
  studentDoc: Pick<Doc<"students">, "groupId">,
) {
  const group = await getStudentEnrollmentGroup(ctx, studentDoc);
  if (!studentSelfServiceEnrollmentAllowed(group)) {
    throw new Error(
      "This student's enrollment is managed by staff. Please contact us to make changes.",
    );
  }
}

function assertClassVisibleToStudent(
  classItem: Pick<Doc<"classes">, "title" | "visibleToGroupIds">,
  studentDoc: Pick<Doc<"students">, "groupId">,
) {
  if (
    !classVisibleToStudentGroup({
      studentGroupId: studentDoc.groupId,
      visibleToGroupIds: classItem.visibleToGroupIds,
    })
  ) {
    throw new Error(`${classItem.title} is not available for this student.`);
  }
}

async function requireAdmin(ctx: QueryCtx) {
  const user = await getCurrentUserOrThrow(ctx);
  if (!isAdmin(user)) {
    throw new Error("Unauthorized");
  }
  return user;
}

async function requireStaff(ctx: QueryCtx) {
  const user = await getCurrentUserOrThrow(ctx);
  if (!isStaff(user)) {
    throw new Error("Unauthorized");
  }
  return user;
}

function validateNamedDateRange(
  name: string,
  startDate: string,
  endDate: string,
) {
  if (!name.trim()) {
    throw new Error("Name is required.");
  }
  if (!startDate || !endDate) {
    throw new Error("Start and end dates are required.");
  }
  if (endDate < startDate) {
    throw new Error("End date must be on or after the start date.");
  }
}

function validateClassAgeRange(minAge?: number, maxAge?: number) {
  for (const [label, age] of [
    ["Minimum age", minAge],
    ["Maximum age", maxAge],
  ] as const) {
    if (age !== undefined && (!Number.isInteger(age) || age < 0)) {
      throw new Error(`${label} must be a whole number of zero or more.`);
    }
  }

  if (minAge !== undefined && maxAge !== undefined && maxAge < minAge) {
    throw new Error(
      "Maximum age must be greater than or equal to minimum age.",
    );
  }
}

async function validateClassVisibilityGroups(
  ctx: DbCtx,
  groupIds?: Id<"groups">[],
) {
  if (!groupIds || groupIds.length === 0) {
    return;
  }
  const uniqueIds = new Set(groupIds);
  if (uniqueIds.size !== groupIds.length) {
    throw new Error("Class visibility groups must be unique.");
  }
  const groups = await Promise.all(
    groupIds.map((groupId) => ctx.db.get(groupId)),
  );
  if (groups.some((group) => !group)) {
    throw new Error("One or more class visibility groups no longer exist.");
  }
}

function normalizeClassVisibilityGroups(groupIds?: Id<"groups">[]) {
  return groupIds && groupIds.length > 0 ? groupIds : undefined;
}

async function setClassSeason(
  ctx: MutationCtx,
  classId: Id<"classes">,
  seasonId?: Id<"seasons">,
) {
  const existingLinks = await ctx.db
    .query("seasonClasses")
    .withIndex("byClass", (q) => q.eq("class", classId))
    .collect();

  if (seasonId) {
    const season = await ctx.db.get(seasonId);
    if (!season) {
      throw new Error("Season not found.");
    }
  }

  await Promise.all(
    existingLinks
      .filter((link) => link.season !== seasonId)
      .map((link) => ctx.db.delete(link._id)),
  );

  if (seasonId && !existingLinks.some((link) => link.season === seasonId)) {
    await ctx.db.insert("seasonClasses", {
      season: seasonId,
      class: classId,
    });
  }
}

async function getEnrollmentRows(ctx: QueryCtx, classId: Id<"classes">) {
  const enrollments = await ctx.db
    .query("classEnrollments")
    .withIndex("byClass", (q) => q.eq("classId", classId))
    .collect();

  return await Promise.all(
    enrollments.map(async (enrollment) => {
      const student = await ctx.db.get(enrollment.student);

      return {
        ...enrollment,
        student,
        photoUrl: student?.photo
          ? await ctx.storage.getUrl(student.photo)
          : null,
        requestedBy: enrollment.requestedBy
          ? await ctx.db.get(enrollment.requestedBy)
          : null,
      };
    }),
  );
}

async function getEnrollmentRowsWithStudentContacts(
  ctx: QueryCtx,
  classId: Id<"classes">,
) {
  const rows = await getEnrollmentRows(ctx, classId);
  return await Promise.all(
    rows.map(async (row) => {
      if (!row.student) {
        return {
          ...row,
          contacts: [],
        };
      }
      const contacts = await ctx.db
        .query("studentContacts")
        .withIndex("byStudent", (q) => q.eq("student", row.student!._id))
        .collect();
      const contactRows = await Promise.all(
        contacts.map(async (contact) => ({
          contact,
          user: contact.user ? await ctx.db.get(contact.user) : null,
        })),
      );
      return {
        ...row,
        contacts: contactRows.sort((left, right) => {
          if (left.contact.isPrimary !== right.contact.isPrimary) {
            return left.contact.isPrimary ? -1 : 1;
          }
          const leftName =
            (left.user ? accountDisplayName(left.user) : undefined) ||
            left.contact.name ||
            left.contact.inviteEmail ||
            "";
          const rightName =
            (right.user ? accountDisplayName(right.user) : undefined) ||
            right.contact.name ||
            right.contact.inviteEmail ||
            "";
          return leftName.localeCompare(rightName);
        }),
      };
    }),
  );
}

async function getSessionSignupRows(ctx: QueryCtx, classId: Id<"classes">) {
  const signups = await ctx.db
    .query("classSessionSignups")
    .withIndex("byClass", (q) => q.eq("classId", classId))
    .collect();

  return await Promise.all(
    signups.map(async (signup) => {
      const [student, session] = await Promise.all([
        ctx.db.get(signup.student),
        ctx.db.get(signup.session),
      ]);
      return {
        ...signup,
        student,
        session,
        photoUrl: student?.photo
          ? await ctx.storage.getUrl(student.photo)
          : null,
        requestedBy: signup.requestedBy
          ? await ctx.db.get(signup.requestedBy)
          : null,
      };
    }),
  );
}

async function getStaffAttendanceSessionRow(
  ctx: QueryCtx,
  session: Doc<"sessions">,
) {
  const classItem = await ctx.db.get(session.classId);
  const enrollments = await getEnrollmentRows(ctx, session.classId);
  const sessionSignups = await ctx.db
    .query("classSessionSignups")
    .withIndex("bySession", (q) => q.eq("session", session._id))
    .collect();
  const sessionStudents = await ctx.db
    .query("sessionStudents")
    .withIndex("bySession", (q) => q.eq("session", session._id))
    .collect();
  const addedStudentRows = await Promise.all(
    sessionStudents.map(async (sessionStudent) => {
      const student = await ctx.db.get(sessionStudent.student);

      return {
        ...sessionStudent,
        status: "session" as const,
        isTrial: false,
        student,
        photoUrl: student?.photo
          ? await ctx.storage.getUrl(student.photo)
          : null,
        requestedBy: await ctx.db.get(sessionStudent.addedBy),
      };
    }),
  );
  const attendance = await ctx.db
    .query("attendanceRecords")
    .withIndex("bySession", (q) => q.eq("session", session._id))
    .collect();
  const classMode = resolvedClassEnrollmentMode(classItem?.enrollmentMode);
  const regularDatedEnrollments =
    classMode === "per_session"
      ? (
          await Promise.all(
            sessionSignups
              .filter(
                (signup) =>
                  signup.trialRequestId === undefined &&
                  (signup.status === "enrolled" || signup.status === "pending"),
              )
              .map(async (signup) => {
                const student = await ctx.db.get(signup.student);
                return {
                  ...signup,
                  status: "session_signup" as const,
                  isTrial: false,
                  student,
                  photoUrl: student?.photo
                    ? await ctx.storage.getUrl(student.photo)
                    : null,
                  requestedBy: signup.requestedBy
                    ? await ctx.db.get(signup.requestedBy)
                    : null,
                };
              }),
          )
        ).filter((row) => row.student?.status === "active")
      : enrollments
          .filter(
            (enrollment) =>
              isAttendanceEnrollmentExpectedOnDate(
                enrollment,
                enrollment.student?.status,
                session.date,
              ),
          )
          .map((enrollment) => ({ ...enrollment, isTrial: false }));
  const trialSignupRows = (
    await Promise.all(
      sessionSignups
        .filter(
          (signup) =>
            signup.trialRequestId !== undefined &&
            (signup.status === "enrolled" || signup.status === "pending"),
        )
        .map(async (signup) => {
          const student = await ctx.db.get(signup.student);
          return {
            ...signup,
            status: "session_signup" as const,
            isTrial: true,
            student,
            photoUrl: student?.photo
              ? await ctx.storage.getUrl(student.photo)
              : null,
            requestedBy: signup.requestedBy
              ? await ctx.db.get(signup.requestedBy)
              : null,
          };
        }),
    )
  ).filter((row) => row.student?.status === "active");
  const datedEnrollments = [...regularDatedEnrollments];
  const datedStudentIds = new Set(
    datedEnrollments
      .map((row) => row.student?._id)
      .filter((id): id is Id<"students"> => Boolean(id)),
  );
  for (const trial of trialSignupRows) {
    if (trial.student && !datedStudentIds.has(trial.student._id)) {
      datedStudentIds.add(trial.student._id);
      datedEnrollments.push(trial);
    }
  }
  const rosterStudentIds = new Set(
    datedEnrollments
      .map((enrollment) => enrollment.student?._id)
      .filter((student): student is Id<"students"> => Boolean(student)),
  );
  const extraStudents = addedStudentRows.filter((row) => {
    if (!row.student || rosterStudentIds.has(row.student._id)) {
      return false;
    }
    rosterStudentIds.add(row.student._id);
    return true;
  });
  const availableStudents = await Promise.all(
    (await ctx.db.query("students").collect())
      .filter(
        (student) =>
          student.status === "active" && !rosterStudentIds.has(student._id),
      )
      .map(async (student) => ({
        student,
        photoUrl: student.photo
          ? await ctx.storage.getUrl(student.photo)
          : null,
      })),
  );

  return {
    session,
    classItem,
    enrollments: [...datedEnrollments, ...extraStudents],
    availableStudents,
    attendance: attendance.filter((record) =>
      rosterStudentIds.has(record.student),
    ),
  };
}

async function getAttendanceSessionSummaryRows(
  ctx: QueryCtx,
  sessions: Doc<"sessions">[],
) {
  const orderedSessions = [...sessions].sort(
    compareAttendanceSessionsByOccurrence,
  );
  const classIds = [
    ...new Set(orderedSessions.map((session) => session.classId)),
  ];
  const classItems = new Map(
    await Promise.all(
      classIds.map(async (classId) => [classId, await ctx.db.get(classId)] as const),
    ),
  );
  const eligibleClassIds = classIds.filter((classId) =>
    isAttendanceClassEligible(classItems.get(classId)),
  );
  const eligibleClassIdSet = new Set(eligibleClassIds);
  const eligibleSessions = orderedSessions.filter((session) =>
    eligibleClassIdSet.has(session.classId),
  );
  const enrollmentsByClass = new Map(
    await Promise.all(
      eligibleClassIds.map(async (classId) => [
        classId,
        await ctx.db
          .query("classEnrollments")
          .withIndex("byClass", (q) => q.eq("classId", classId))
          .collect(),
      ] as const),
    ),
  );
  const sessionData = await Promise.all(
    eligibleSessions.map(async (session) => {
      const [signups, addedStudents, attendance] = await Promise.all([
        ctx.db
          .query("classSessionSignups")
          .withIndex("bySession", (q) => q.eq("session", session._id))
          .collect(),
        ctx.db
          .query("sessionStudents")
          .withIndex("bySession", (q) => q.eq("session", session._id))
          .collect(),
        ctx.db
          .query("attendanceRecords")
          .withIndex("bySession", (q) => q.eq("session", session._id))
          .collect(),
      ]);
      return { session, signups, addedStudents, attendance };
    }),
  );
  const studentIds = new Set<Id<"students">>();
  for (const enrollments of enrollmentsByClass.values()) {
    for (const enrollment of enrollments) studentIds.add(enrollment.student);
  }
  for (const row of sessionData) {
    for (const signup of row.signups) studentIds.add(signup.student);
    for (const addedStudent of row.addedStudents) {
      studentIds.add(addedStudent.student);
    }
  }
  const students = new Map(
    await Promise.all(
      [...studentIds].map(async (studentId) => [
        studentId,
        await ctx.db.get(studentId),
      ] as const),
    ),
  );

  return sessionData.map((row) => {
    const classItem = classItems.get(row.session.classId) || null;
    const classMode = resolvedClassEnrollmentMode(classItem?.enrollmentMode);
    const rosterStudentIds = new Set<Id<"students">>();

    if (classMode !== "per_session") {
      for (const enrollment of enrollmentsByClass.get(row.session.classId) || []) {
        if (
          isAttendanceEnrollmentExpectedOnDate(
            enrollment,
            students.get(enrollment.student)?.status,
            row.session.date,
          )
        ) {
          rosterStudentIds.add(enrollment.student);
        }
      }
    }
    for (const signup of row.signups) {
      if (
        (classMode === "per_session" || signup.trialRequestId !== undefined) &&
        (signup.status === "enrolled" || signup.status === "pending") &&
        students.get(signup.student)?.status === "active"
      ) {
        rosterStudentIds.add(signup.student);
      }
    }
    for (const addedStudent of row.addedStudents) {
      if (students.get(addedStudent.student)) {
        rosterStudentIds.add(addedStudent.student);
      }
    }

    return {
      session: row.session,
      classItem,
      enrollmentCount: rosterStudentIds.size,
      attendanceCount: countRosterAttendance(
        row.attendance.map((record) => record.student),
        rosterStudentIds,
      ),
    };
  });
}

function canAccessAttendanceSession(
  user: Doc<"users">,
  row: {
    session: Pick<Doc<"sessions">, "assignedStaff" | "substitute">;
    classItem: Pick<Doc<"classes">, "assignedStaff"> | null;
  },
) {
  return Boolean(
    isAdmin(user) ||
    row.session.assignedStaff?.includes(user._id) ||
    row.session.substitute === user._id ||
    row.classItem?.assignedStaff?.includes(user._id)
  );
}

export const currentUserAccess = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    return {
      user,
      isAdmin: isAdmin(user),
      isStaff: isStaff(user),
    };
  },
});

export const searchApplication = query({
  args: {
    search: v.string(),
    activeRole: roleValidator,
  },
  handler: async (ctx, { search, activeRole }) => {
    const user = await getCurrentUser(ctx);
    const normalizedSearch = search.trim().toLowerCase();
    if (
      !user ||
      normalizedSearch.length === 0 ||
      !hasUserRole(user, activeRole)
    ) {
      return {
        accounts: [],
        students: [],
        classes: [],
        seasons: [],
      };
    }

    const includesSearch = (...values: Array<string | undefined>) =>
      values.some((value) => value?.toLowerCase().includes(normalizedSearch));
    const accountEmail = (account: Doc<"users">) =>
      Array.isArray(account.email) ? account.email.join(", ") : account.email;

    const accounts =
      activeRole === "admin"
        ? (await ctx.db.query("users").collect())
            .filter((account) =>
              includesSearch(
                account.name,
                account.firstName,
                account.lastName,
                [account.firstName, account.lastName].filter(Boolean).join(" "),
                accountEmail(account),
                ...resolveUserRoles(account),
              ),
            )
            .sort((a, b) =>
              accountDisplayName(a).localeCompare(accountDisplayName(b)),
            )
            .slice(0, 10)
            .map((account) => ({
              id: account._id,
              title: accountDisplayName(account),
              subtitle: [
                accountEmail(account),
                resolveUserRoles(account).join(", "),
              ]
                .filter(Boolean)
                .join(" · "),
              href: `/admin/accounts/${account._id}`,
            }))
        : [];

    const studentDocs =
      activeRole === "admin"
        ? await ctx.db.query("students").collect()
        : activeRole === "member"
          ? await Promise.all(
              (
                await ctx.db
                  .query("studentContacts")
                  .withIndex("byUser", (q) => q.eq("user", user._id))
                  .collect()
              ).map((contact) => ctx.db.get(contact.student)),
            )
          : [];
    const seenStudents = new Set<Id<"students">>();
    const students = studentDocs
      .filter((student): student is Doc<"students"> => student !== null)
      .filter((student) => {
        if (seenStudents.has(student._id)) {
          return false;
        }
        seenStudents.add(student._id);
        return includesSearch(
          student.firstName,
          student.lastName,
          student.preferredName,
          `${student.firstName} ${student.lastName}`,
        );
      })
      .sort((a, b) =>
        (a.preferredName || `${a.firstName} ${a.lastName}`).localeCompare(
          b.preferredName || `${b.firstName} ${b.lastName}`,
        ),
      )
      .slice(0, 10)
      .map((student) => ({
        id: student._id,
        title:
          student.preferredName || `${student.firstName} ${student.lastName}`,
        subtitle: `${student.firstName} ${student.lastName} · ${student.status}`,
        href:
          activeRole === "admin"
            ? `/admin/students/${student._id}`
            : `/students/${student._id}`,
      }));

    const classDocs = await ctx.db.query("classes").collect();
    const classes = classDocs
      .filter((classItem) => {
        if (activeRole === "admin") {
          return true;
        }
        if (isClassOnPublicationHold(classItem)) return false;
        if (activeRole === "staff") {
          return (
            classItem.status === "published" &&
            classItem.assignedStaff?.includes(user._id)
          );
        }
        return classItem.status === "published";
      })
      .filter((classItem) =>
        includesSearch(
          classItem.title,
          classItem.description,
          classItem.scheduleSummary,
          classItem.location,
        ),
      )
      .sort(compareClassesBySchedule)
      .slice(0, 10)
      .map((classItem) => ({
        id: classItem._id,
        title: classItem.title,
        subtitle: [
          classItem.scheduleSummary,
          classItem.location,
          activeRole === "admin" ? classItem.status : undefined,
        ]
          .filter(Boolean)
          .join(" · "),
        href:
          activeRole === "admin"
            ? `/admin/classes/${classItem._id}`
            : `/classes/${classItem._id}`,
      }));

    const seasons =
      activeRole === "admin" || activeRole === "member"
        ? (await ctx.db.query("seasons").collect())
            .filter(
              (season) =>
                activeRole === "admin" ||
                season.endDate >= todayValue("America/New_York"),
            )
            .filter((season) =>
              includesSearch(season.name, season.startDate, season.endDate),
            )
            .sort((a, b) => b.startDate.localeCompare(a.startDate))
            .slice(0, 10)
            .map((season) => ({
              id: season._id,
              title: season.name,
              subtitle: `${season.startDate} - ${season.endDate}`,
              href:
                activeRole === "admin"
                  ? `/admin/classes?season=${season._id}`
                  : `/classes?season=${season._id}`,
            }))
        : [];

    return {
      accounts,
      students,
      classes,
      seasons,
    };
  },
});

export const listPublishedClasses = query({
  args: {
    seasonId: v.optional(v.id("seasons")),
    studentId: v.optional(v.id("students")),
    filterByAge: v.boolean(),
    weekday: v.optional(weekdayValidator),
  },
  handler: async (ctx, { seasonId, studentId, filterByAge, weekday }) => {
    const user = await getCurrentUser(ctx);
    let classes = await ctx.db
      .query("classes")
      .withIndex("byStatus", (q) => q.eq("status", "published"))
      .collect();

    classes = classes.filter(row => !isClassOnPublicationHold(row));

    if (seasonId) {
      const seasonClassIds = new Set(
        (
          await ctx.db
            .query("seasonClasses")
            .withIndex("bySeason", (q) => q.eq("season", seasonId))
            .collect()
        ).map((link) => link.class),
      );
      classes = classes.filter((classItem) =>
        seasonClassIds.has(classItem._id),
      );
    }

    if (weekday) {
      classes = classes.filter((classItem) =>
        classMatchesWeekday(classItem, weekday as ClassWeekday),
      );
    }

    let selectedStudent: Doc<"students"> | null = null;
    let selectedContact: Doc<"studentContacts"> | null = null;
    if (studentId) {
      if (!user) {
        return [];
      }
      selectedContact = await ctx.db
        .query("studentContacts")
        .withIndex("byUser", (q) => q.eq("user", user._id))
        .collect()
        .then(
          (contacts) =>
            contacts.find((candidate) => candidate.student === studentId) ||
            null,
        );
      if (!selectedContact) {
        throw new Error("Student is not connected to this account.");
      }

      selectedStudent = await ctx.db.get(studentId);
      const age = calculateAgeOnDate(
        selectedStudent?.dateOfBirth,
        todayValue("America/New_York"),
      );
      if (filterByAge) {
        classes = classes.filter((classItem) =>
          classMatchesAge(classItem, age),
        );
      }
    }

    const selectedStudentAge = calculateAgeOnDate(
      selectedStudent?.dateOfBirth,
      todayValue("America/New_York"),
    );
    const selectedStudentGroup = selectedStudent
      ? await getStudentEnrollmentGroup(ctx, selectedStudent)
      : null;
    const selfServiceAllowed =
      studentSelfServiceEnrollmentAllowed(selectedStudentGroup);
    if (selectedStudent) {
      classes = classes.filter((classItem) =>
        classVisibleToStudentGroup({
          studentGroupId: selectedStudent?.groupId,
          visibleToGroupIds: classItem.visibleToGroupIds,
        }),
      );
    } else {
      classes = classes.filter(
        (classItem) =>
          !classItem.visibleToGroupIds ||
          classItem.visibleToGroupIds.length === 0,
      );
    }
    const rows = await Promise.all(
      classes.sort(compareClassesBySchedule).map(async (classItem) => {
        const [enrollments, sessions, sessionSignups] = await Promise.all([
          ctx.db
            .query("classEnrollments")
            .withIndex("byClass", (q) => q.eq("classId", classItem._id))
            .collect(),
          ctx.db
            .query("sessions")
            .withIndex("byClass", (q) => q.eq("classId", classItem._id))
            .collect(),
          ctx.db
            .query("classSessionSignups")
            .withIndex("byClass", (q) => q.eq("classId", classItem._id))
            .collect(),
        ]);
        const today = todayValue(classItem.timezone);
        const studentEnrollment = studentId
          ? enrollments.find((enrollment) => enrollment.student === studentId)
          : undefined;
        const studentSignups = new Map(
          sessionSignups
            .filter(
              (signup) =>
                signup.student === studentId &&
                isActiveSessionSignup(signup.status),
            )
            .map((signup) => [signup.session, signup]),
        );
        const activeEnrollmentCount = enrollments.filter(
          (enrollment) =>
            enrollment.status === "pending" || enrollment.status === "enrolled",
        ).length;

        return {
          classItem,
          enrollment: studentEnrollment || null,
          activeEnrollmentCount,
          ageEligible: classMatchesAge(classItem, selectedStudentAge),
          canManage:
            (selectedContact?.canManage ?? false) && selfServiceAllowed,
          selfServiceManaged: !selfServiceAllowed,
          sessions: sessions
            .filter(
              (session) =>
                session.active &&
                session.status !== "cancelled" &&
                session.date >= today,
            )
            .sort(
              (left, right) =>
                left.date.localeCompare(right.date) ||
                (left.startTime || "").localeCompare(right.startTime || ""),
            )
            .map((session) => ({
              session,
              signup: studentSignups.get(session._id) || null,
              activeSignupCount: sessionSignups.filter(
                (signup) =>
                  signup.session === session._id &&
                  occupiesSessionCapacity(signup.status),
              ).length,
            })),
        };
      }),
    );

    return rows;
  },
});

export const estimateMyClassSelections = query({
  args: {
    student: v.id("students"),
    recurringClassIds: v.array(v.id("classes")),
    sessionSelections: v.array(classSessionSelectionValidator),
    startDate: v.optional(v.string()),
    endDate: v.optional(v.string()),
  },
  handler: async (
    ctx,
    { student, recurringClassIds, sessionSelections, startDate, endDate },
  ) => {
    const user = await getCurrentUserOrThrow(ctx);
    const studentDoc = await ctx.db.get(student);
    if (
      !studentDoc ||
      studentDoc.status !== "active" ||
      !(await canManageStudent(ctx, user, student))
    ) {
      throw new Error("Student is unavailable for enrollment.");
    }
    await assertStudentSelfServiceEnrollmentAllowed(ctx, studentDoc);

    const today = todayValue("America/New_York");
    const studentAge = calculateAgeOnDate(studentDoc.dateOfBirth, today);
    const currentEnrollments = await ctx.db
      .query("classEnrollments")
      .withIndex("byStudent", (q) => q.eq("student", student))
      .collect();
    const currentRows = await Promise.all(
      currentEnrollments
        .filter((enrollment) => enrollment.status === "enrolled")
        .map(async (enrollment) => ({
          enrollment,
          classItem: await ctx.db.get(enrollment.classId),
        })),
    );
    const currentWeeklyMinutes = currentRows.reduce((total, row) => {
      const { classItem, enrollment } = row;
      if (
        !classItem ||
        isClassOnPublicationHold(classItem) ||
        classItem.status === "archived" ||
        resolvedClassEnrollmentMode(classItem.enrollmentMode) !== "standard" ||
        (enrollment.endDate && enrollment.endDate < today) ||
        (classItem.endDate && classItem.endDate < today)
      ) {
        return total;
      }
      return total + classWeeklyMinutes(classItem);
    }, 0);

    const uniqueRecurringIds = [...new Set(recurringClassIds)];
    if (
      uniqueRecurringIds.length === 0 &&
      (startDate !== undefined || endDate !== undefined)
    ) {
      throw new Error(
        "A specific date range only applies to regular tuition classes.",
      );
    }
    validateSpecificEnrollmentDateRange({
      startDate,
      endDate,
      today,
    });
    const recurringClasses = await Promise.all(
      uniqueRecurringIds.map((classId) => ctx.db.get(classId)),
    );
    let selectedRecurringWeeklyMinutes = 0;
    const recurringSelections = [];
    for (const classItem of recurringClasses) {
      if (
        !classItem ||
        isClassOnPublicationHold(classItem) ||
        classItem.status !== "published" ||
        resolvedClassEnrollmentMode(classItem.enrollmentMode) !== "standard"
      ) {
        throw new Error("One or more selected classes are unavailable.");
      }
      if (!resolvedClassEnrollmentOpen(classItem.enrollmentOpen)) {
        throw new Error(
          `${classItem.title} is closed to self-service enrollment.`,
        );
      }
      assertClassVisibleToStudent(classItem, studentDoc);
      if (!classMatchesAge(classItem, studentAge)) {
        throw new Error(`${classItem.title} does not match the student's age.`);
      }
      validateSpecificEnrollmentDateRange({
        startDate,
        endDate,
        today,
        classStartDate: classItem.startDate,
        classEndDate: classItem.endDate,
        classTitle: classItem.title,
      });
      const existing = currentEnrollments.find(
        (enrollment) => enrollment.classId === classItem._id,
      );
      if (
        existing?.status === "enrolled" ||
        existing?.status === "pending" ||
        existing?.status === "waitlisted"
      ) {
        continue;
      }
      const weeklyMinutes = classWeeklyMinutes(classItem);
      selectedRecurringWeeklyMinutes += weeklyMinutes;
      recurringSelections.push({
        classId: classItem._id,
        title: classItem.title,
        weeklyMinutes,
      });
    }

    const selectedSessionChargesCents: number[] = [];
    const perSessionSelections = [];
    for (const selection of sessionSelections) {
      const classItem = await ctx.db.get(selection.classId);
      if (
        !classItem ||
        isClassOnPublicationHold(classItem) ||
        classItem.status !== "published" ||
        resolvedClassEnrollmentMode(classItem.enrollmentMode) !== "per_session"
      ) {
        throw new Error(
          "One or more selected session classes are unavailable.",
        );
      }
      if (!resolvedClassEnrollmentOpen(classItem.enrollmentOpen)) {
        throw new Error(
          `${classItem.title} is closed to self-service enrollment.`,
        );
      }
      assertClassVisibleToStudent(classItem, studentDoc);
      validateClassEnrollmentConfig(
        "per_session",
        classItem.perSessionPriceCents,
      );
      if (!classMatchesAge(classItem, studentAge)) {
        throw new Error(`${classItem.title} does not match the student's age.`);
      }
      const uniqueSessionIds = [...new Set(selection.sessionIds)];
      const existingSignups = await ctx.db
        .query("classSessionSignups")
        .withIndex("byClassStudent", (q) =>
          q.eq("classId", classItem._id).eq("student", student),
        )
        .collect();
      const activeExistingIds = new Set(
        existingSignups
          .filter((signup) => isActiveSessionSignup(signup.status))
          .map((signup) => signup.session),
      );
      const newSessionIds = uniqueSessionIds.filter(
        (sessionId) => !activeExistingIds.has(sessionId),
      );
      const sessions = await Promise.all(
        newSessionIds.map((sessionId) => ctx.db.get(sessionId)),
      );
      for (const session of sessions) {
        if (
          !session ||
          session.classId !== classItem._id ||
          !session.active ||
          session.status === "cancelled" ||
          session.date < todayValue(classItem.timezone)
        ) {
          throw new Error("One or more selected sessions are unavailable.");
        }
        selectedSessionChargesCents.push(classItem.perSessionPriceCents!);
      }
      if (newSessionIds.length > 0) {
        perSessionSelections.push({
          classId: classItem._id,
          title: classItem.title,
          sessionCount: newSessionIds.length,
          amountCents: newSessionIds.length * classItem.perSessionPriceCents!,
        });
      }
    }

    const activeSchema = await ctx.db
      .query("pricingSchemas")
      .withIndex("byStatus", (q) => q.eq("status", "active"))
      .first();
    const tiers = activeSchema
      ? await ctx.db
          .query("tuitionPricingTiers")
          .withIndex("byPricingSchemaOrder", (q) =>
            q.eq("pricingSchemaId", activeSchema._id),
          )
          .collect()
      : [];
    const estimate = calculateEnrollmentEstimate({
      currentWeeklyMinutes,
      selectedRecurringWeeklyMinutes,
      selectedSessionChargesCents,
      tiers,
    });
    const currentTier = matchTuitionTier(tiers, currentWeeklyMinutes);
    const proposedTier = matchTuitionTier(
      tiers,
      currentWeeklyMinutes + selectedRecurringWeeklyMinutes,
    );

    return {
      ...estimate,
      pricingSchema: activeSchema
        ? {
            name: activeSchema.name,
            version: activeSchema.version,
          }
        : null,
      currentTierLabel: currentTier?.label,
      proposedTierLabel: proposedTier?.label,
      recurringSelections,
      perSessionSelections,
    };
  },
});

export const listCurrentAndFutureSeasons = query({
  args: {},
  handler: async (ctx) => {
    const today = todayValue("America/New_York");
    return (await ctx.db.query("seasons").collect())
      .filter((season) => season.endDate >= today)
      .sort((a, b) => a.startDate.localeCompare(b.startDate));
  },
});

export const listMyStudentsForClassSelection = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) {
      return [];
    }

    const contacts = await ctx.db
      .query("studentContacts")
      .withIndex("byUser", (q) => q.eq("user", user._id))
      .collect();

    return (
      await Promise.all(
        contacts.map(async (contact) => {
          const student = await ctx.db.get(contact.student);
          if (!student) {
            return null;
          }
          const group = await getStudentEnrollmentGroup(ctx, student);
          return {
            student,
            contact,
            selfServiceEnrollmentAllowed:
              studentSelfServiceEnrollmentAllowed(group),
            photoUrl: student.photo
              ? await ctx.storage.getUrl(student.photo)
              : null,
          };
        }),
      )
    ).filter((row) => row !== null);
  },
});

export const getClassForSignup = query({
  args: { classId: v.id("classes") },
  handler: async (ctx, { classId }) => {
    const user = await getCurrentUser(ctx);
    const classItem = await ctx.db.get(classId);
    if (!classItem || isClassOnPublicationHold(classItem) || classItem.status !== "published") {
      return null;
    }
    const sessions = await ctx.db
      .query("sessions")
      .withIndex("byClass", (q) => q.eq("classId", classId))
      .collect();
    const enrollments = await ctx.db
      .query("classEnrollments")
      .withIndex("byClass", (q) => q.eq("classId", classId))
      .collect();
    const activeEnrollmentCount = enrollments.filter((enrollment) =>
      isActiveClassEnrollmentStatus(enrollment.status),
    ).length;
    const contacts = user
      ? await ctx.db
          .query("studentContacts")
          .withIndex("byUser", (q) => q.eq("user", user._id))
          .collect()
      : [];
    if (classItem.visibleToGroupIds && classItem.visibleToGroupIds.length > 0) {
      const connectedStudents = await Promise.all(
        contacts.map((contact) => ctx.db.get(contact.student)),
      );
      const hasVisibleStudent = connectedStudents.some(
        (student) =>
          student &&
          classVisibleToStudentGroup({
            studentGroupId: student.groupId,
            visibleToGroupIds: classItem.visibleToGroupIds,
          }),
      );
      if (!hasVisibleStudent) {
        return null;
      }
    }
    const connectedStudentIds = new Set(
      contacts.map((contact) => contact.student),
    );
    const allSessionSignups = await ctx.db
      .query("classSessionSignups")
      .withIndex("byClass", (q) => q.eq("classId", classId))
      .collect();
    const today = todayValue(classItem.timezone);

    return {
      classItem,
      sessions: sessions
        .filter(
          (session) =>
            session.active &&
            session.status !== "cancelled" &&
            session.date >= today,
        )
        .sort(
          (left, right) =>
            left.date.localeCompare(right.date) ||
            (left.startTime || "").localeCompare(right.startTime || ""),
        ),
      activeEnrollmentCount:
        resolvedClassEnrollmentMode(classItem.enrollmentMode) === "per_session"
          ? allSessionSignups.filter((signup) =>
              isActiveSessionSignup(signup.status),
            ).length
          : activeEnrollmentCount,
      sessionSignups: allSessionSignups.filter((signup) =>
        connectedStudentIds.has(signup.student),
      ),
    };
  },
});

export const listMyStudents = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) {
      return [];
    }

    const contacts = await ctx.db
      .query("studentContacts")
      .withIndex("byUser", (q) => q.eq("user", user._id))
      .collect();

    return await Promise.all(
      contacts.map(async (contact) => {
        const student = await ctx.db.get(contact.student);
        const enrollments = await ctx.db
          .query("classEnrollments")
          .withIndex("byStudent", (q) => q.eq("student", contact.student))
          .collect();
        const classes = await Promise.all(
          enrollments
            .filter((enrollment) =>
              isActiveClassEnrollmentStatus(enrollment.status),
            )
            .map(async (enrollment) => ({
              enrollment,
              classItem: await ctx.db.get(enrollment.classId),
            })),
        );

        return {
          contact,
          student,
          photoUrl: student?.photo
            ? await ctx.storage.getUrl(student.photo)
            : null,
          classes: classes
            .filter(({ classItem }) => classItem !== null && !isClassOnPublicationHold(classItem))
            .sort(compareRowsByClassSchedule),
          perSessionClasses: student
            ? (await getStudentPerSessionClasses(ctx, student._id)).map(
                (row) => ({
                  classItem: row.classItem,
                  selectedCount: row.selectedSessions.length,
                }),
              )
            : [],
        };
      }),
    );
  },
});

async function getStudentBuddyAssignments(ctx: QueryCtx, student: Id<"students">) {
  const [studentAssignments, buddyAssignments] = await Promise.all([
    ctx.db
      .query("buddies")
      .withIndex("byStudent", (q) => q.eq("student", student))
      .collect(),
    ctx.db
      .query("buddies")
      .withIndex("byBuddy", (q) => q.eq("buddy", student))
      .collect(),
  ]);

  return Array.from(
    new Map(
      [...studentAssignments, ...buddyAssignments].map((row) => [row._id, row]),
    ).values(),
  ).sort(
    (a, b) => a._creationTime - b._creationTime || a._id.localeCompare(b._id),
  );
}

export const getBuddySheetUrl = query({
  args: { student: v.id("students"), storageId: v.id("_storage") },
  handler: async (ctx, { student, storageId }) => {
    const user = await getCurrentUser(ctx);
    if (!user || !(await canManageStudent(ctx, user, student))) return null;
    const studentDoc = await ctx.db.get(student);
    if (!studentDoc) return null;
    if (isAdmin(user) && studentDoc.buddySheet === storageId) {
      return await ctx.storage.getUrl(storageId);
    }

    const assignments = await getStudentBuddyAssignments(ctx, student);
    const buddies = await Promise.all(
      assignments.map((assignment) =>
        ctx.db.get(
          assignment.student === student ? assignment.buddy : assignment.student,
        ),
      ),
    );
    if (!buddies.some((buddy) => buddy?.buddySheet === storageId)) return null;

    return await ctx.storage.getUrl(storageId);
  },
});

export const getMyStudent = query({
  args: { student: v.id("students") },
  handler: async (ctx, { student }) => {
    const user = await getCurrentUser(ctx);
    if (!user || !(await canManageStudent(ctx, user, student))) {
      return null;
    }

    const studentDoc = await ctx.db.get(student);
    if (!studentDoc) {
      return null;
    }

    const contact = await ctx.db
      .query("studentContacts")
      .withIndex("byUser", (q) => q.eq("user", user._id))
      .collect()
      .then((contacts) =>
        contacts.find((candidate) => candidate.student === student),
      );
    const enrollments = await ctx.db
      .query("classEnrollments")
      .withIndex("byStudent", (q) => q.eq("student", student))
      .collect();

    const enrollmentRows = await Promise.all(
      enrollments
        .filter((enrollment) =>
          isActiveClassEnrollmentStatus(enrollment.status),
        )
        .map(async (enrollment) => ({
          ...enrollment,
          classItem: await ctx.db.get(enrollment.classId),
        })),
    );

    const buddyAssignments = await getStudentBuddyAssignments(ctx, student);
    const buddies = await Promise.all(
      buddyAssignments.map(async (assignment) => {
        const buddy = await ctx.db.get(
          assignment.student === student ? assignment.buddy : assignment.student,
        );
        return {
          _id: assignment._id,
          current: assignment.current,
          year: assignment.year,
          notes: assignment.notes,
          buddy: buddy
            ? {
                firstName: buddy.firstName,
                lastName: buddy.lastName,
                preferredName: buddy.preferredName,
                photoUrl: buddy.photo
                  ? await ctx.storage.getUrl(buddy.photo)
                  : null,
                buddySheet: buddy.buddySheet,
              }
            : null,
        };
      }),
    );

    return {
      student: studentDoc,
      contact: contact || null,
      photoUrl: studentDoc.photo
        ? await ctx.storage.getUrl(studentDoc.photo)
        : null,
      enrollments: enrollmentRows.filter(row => !isClassOnPublicationHold(row.classItem)).sort(compareRowsByClassSchedule),
      perSessionClasses: await getStudentPerSessionClasses(ctx, student),
      hasBuddyAssignments: buddyAssignments.length > 0,
      buddies,
    };
  },
});

export const createStudentForCurrentUser = mutation({
  args: {
    firstName: v.string(),
    lastName: v.string(),
    preferredName: v.optional(v.string()),
    dateOfBirth: v.optional(v.string()),
    gender: studentGenderValidator,
    school: v.string(),
    allergies: v.string(),
    recital: v.boolean(),
    relationship: v.optional(v.string()),
  },
  handler: async (
    ctx,
    {
      firstName,
      lastName,
      preferredName,
      dateOfBirth,
      gender,
      school,
      allergies,
      recital,
      relationship,
    },
  ) => {
    const user = await getCurrentUserOrThrow(ctx);
    const student = await ctx.db.insert("students", {
      firstName,
      lastName,
      preferredName,
      dateOfBirth,
      gender,
      school,
      allergies,
      recital,
      status: "active",
    });

    await ctx.db.insert("studentContacts", {
      student,
      user: user._id,
      relationship,
      canManage: true,
      isPrimary: true,
    });

    return student;
  },
});

export const generateStudentPhotoUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    await getCurrentUserOrThrow(ctx);
    return await ctx.storage.generateUploadUrl();
  },
});

export const updateMyStudent = mutation({
  args: {
    student: v.id("students"),
    firstName: v.string(),
    lastName: v.string(),
    preferredName: v.optional(v.string()),
    dateOfBirth: v.optional(v.string()),
    gender: studentGenderValidator,
    school: v.string(),
    allergies: v.string(),
    recital: v.boolean(),
    photo: v.optional(v.id("_storage")),
    notes: v.optional(v.string()),
  },
  handler: async (ctx, { student, ...updates }) => {
    const user = await getCurrentUserOrThrow(ctx);
    if (!(await canManageStudent(ctx, user, student))) {
      throw new Error("Unauthorized");
    }

    await ctx.db.patch(student, updates);
  },
});

export const signUpStudentForClass = mutation({
  args: {
    classId: v.id("classes"),
    student: v.id("students"),
  },
  handler: async (ctx, { classId, student }) => {
    const user = await getCurrentUserOrThrow(ctx);
    const [classItem, studentDoc] = await Promise.all([
      ctx.db.get(classId),
      ctx.db.get(student),
    ]);
    if (!classItem || isClassOnPublicationHold(classItem) || classItem.status !== "published") {
      throw new Error("Class is not available for signup");
    }
    if (!studentDoc || studentDoc.status !== "active") {
      throw new Error("Student is unavailable for enrollment.");
    }
    if (resolvedClassEnrollmentMode(classItem.enrollmentMode) !== "standard") {
      throw new Error("Choose individual sessions for this class.");
    }
    if (!resolvedClassEnrollmentOpen(classItem.enrollmentOpen)) {
      throw new Error("Enrollment is closed for this class.");
    }
    await assertStudentSelfServiceEnrollmentAllowed(ctx, studentDoc);
    assertClassVisibleToStudent(classItem, studentDoc);

    const contact = await ctx.db
      .query("studentContacts")
      .withIndex("byUser", (q) => q.eq("user", user._id))
      .collect()
      .then((contacts) =>
        contacts.find(
          (candidate) => candidate.student === student && candidate.canManage,
        ),
      );

    if (!contact && !isAdmin(user)) {
      throw new Error("Unauthorized");
    }

    const existing = await ctx.db
      .query("classEnrollments")
      .withIndex("byClassStudent", (q) =>
        q.eq("classId", classId).eq("student", student),
      )
      .unique();

    if (existing) {
      return existing._id;
    }

    const enrollmentId = await ctx.db.insert("classEnrollments", {
      classId,
      student,
      requestedBy: user._id,
      status: "pending",
      startDate: todayValue(classItem.timezone),
      updatedAt: Date.now(),
    });
    await notifyAdminsOfPendingEnrollment(ctx, {
      enrollmentId,
      requestedBy: user._id,
      student: studentDoc,
      classItem,
    });
    return enrollmentId;
  },
});

async function validateSelectedSessions(
  ctx: MutationCtx,
  classItem: Doc<"classes">,
  sessionIds: Id<"sessions">[],
) {
  if (resolvedClassEnrollmentMode(classItem.enrollmentMode) !== "per_session") {
    throw new Error("This class does not use per-session signup.");
  }
  validateClassEnrollmentConfig("per_session", classItem.perSessionPriceCents);
  const uniqueSessionIds = [...new Set(sessionIds)];
  if (uniqueSessionIds.length === 0) {
    throw new Error("Select at least one session.");
  }
  const today = todayValue(classItem.timezone);
  const sessions = await Promise.all(
    uniqueSessionIds.map((sessionId) => ctx.db.get(sessionId)),
  );
  for (const session of sessions) {
    if (
      !session ||
      session.classId !== classItem._id ||
      !session.active ||
      session.status === "cancelled" ||
      session.date < today
    ) {
      throw new Error("One or more selected sessions are unavailable.");
    }
  }
  return sessions as Doc<"sessions">[];
}

async function syncStudentSessionSignups(
  ctx: MutationCtx,
  {
    classItem,
    student,
    requestedBy,
    sessionIds,
    status,
    preserveEnrolledSelections = false,
  }: {
    classItem: Doc<"classes">;
    student: Id<"students">;
    requestedBy?: Id<"users">;
    sessionIds: Id<"sessions">[];
    status: SessionSignupStatus;
    preserveEnrolledSelections?: boolean;
  },
) {
  if (sessionIds.length > 0) {
    await validateSelectedSessions(ctx, classItem, sessionIds);
  } else {
    if (
      resolvedClassEnrollmentMode(classItem.enrollmentMode) !== "per_session"
    ) {
      throw new Error("This class does not use per-session signup.");
    }
    validateClassEnrollmentConfig(
      "per_session",
      classItem.perSessionPriceCents,
    );
  }
  const selected = new Set(sessionIds);
  const allExisting = await ctx.db
    .query("classSessionSignups")
    .withIndex("byClassStudent", (q) =>
      q.eq("classId", classItem._id).eq("student", student),
    )
    .collect();
  const activeTrials = allExisting.filter(
    (signup) =>
      signup.trialRequestId !== undefined &&
      isActiveSessionSignup(signup.status),
  );
  if (activeTrials.some((signup) => selected.has(signup.session))) {
    throw new Error(
      "A selected session is already reserved as an approved trial.",
    );
  }
  const existing = allExisting.filter(
    (signup) => signup.trialRequestId === undefined,
  );
  const previousSessionIds = existing
    .filter((signup) => isActiveSessionSignup(signup.status))
    .map((signup) => signup.session);
  assertClassCopyComplete(classItem);
  const now = Date.now();
  const today = todayValue(classItem.timezone);
  const existingBySession = new Map(
    existing.map((signup) => [signup.session, signup]),
  );

  if (classItem.capacity !== undefined && occupiesSessionCapacity(status)) {
    for (const session of selected) {
      const existingSignup = existingBySession.get(session);
      if (existingSignup && occupiesSessionCapacity(existingSignup.status)) {
        continue;
      }
      const activeSignupCount = (
        await ctx.db
          .query("classSessionSignups")
          .withIndex("bySession", (q) => q.eq("session", session))
          .collect()
      ).filter((signup) => occupiesSessionCapacity(signup.status)).length;
      if (activeSignupCount >= classItem.capacity) {
        const sessionDoc = await ctx.db.get(session);
        throw new Error(
          `${sessionDoc?.date || "A selected session"} is at capacity.`,
        );
      }
    }
  }

  const editableExisting = [];
  for (const signup of existing) {
    const signupSession = await ctx.db.get(signup.session);
    if (
      !signupSession ||
      signupSession.date < today ||
      !signupSession.active ||
      signupSession.status === "cancelled"
    ) {
      selected.delete(signup.session);
      continue;
    }
    editableExisting.push(signup);
  }

  const actions = planSessionSignupSync(
    editableExisting.map((signup) => ({
      signupId: signup._id,
      sessionId: signup.session,
      status: signup.status,
    })),
    [...selected],
    status,
    preserveEnrolledSelections,
  );
  const existingById = new Map(
    editableExisting.map((signup) => [signup._id, signup]),
  );
  for (const action of actions) {
    if (action.action === "preserve") continue;
    if (action.action === "cancel") {
      await ctx.db.patch(action.signupId as Id<"classSessionSignups">, {
        status: "cancelled",
        updatedAt: now,
      });
      continue;
    }
    if (action.action === "update") {
      const signup = existingById.get(
        action.signupId as Id<"classSessionSignups">,
      );
      await ctx.db.patch(action.signupId as Id<"classSessionSignups">, {
        status: action.status,
        requestedBy: requestedBy || signup?.requestedBy,
        updatedAt: now,
      });
      continue;
    }
    await ctx.db.insert("classSessionSignups", {
      classId: classItem._id,
      session: action.sessionId as Id<"sessions">,
      student,
      requestedBy,
      status: action.status,
      unitPriceCents: classItem.perSessionPriceCents!,
      createdAt: now,
      updatedAt: now,
    });
  }

  const resultingSignups = await ctx.db
    .query("classSessionSignups")
    .withIndex("byClassStudent", (q) =>
      q.eq("classId", classItem._id).eq("student", student),
    )
    .collect();
  const change = getSessionSelectionChange(
    previousSessionIds,
    resultingSignups
      .filter((signup) => isActiveSessionSignup(signup.status))
      .map((signup) => signup.session),
  );
  if (change) {
    const studentDoc = await ctx.db.get(student);
    if (studentDoc) {
      await recordActivityEvent(ctx, {
        ...buildPerSessionSignupEvent({
          studentId: student,
          studentName: studentDisplayName(studentDoc),
          classId: classItem._id,
          className: classItem.title,
          actorId: requestedBy,
          change,
        }),
      });
    }
  }
}

export const signUpStudentForSessions = mutation({
  args: {
    classId: v.id("classes"),
    student: v.id("students"),
    sessions: v.array(v.id("sessions")),
  },
  handler: async (ctx, { classId, student, sessions }) => {
    const user = await getCurrentUserOrThrow(ctx);
    const [classItem, studentDoc] = await Promise.all([
      ctx.db.get(classId),
      ctx.db.get(student),
    ]);
    if (!classItem || isClassOnPublicationHold(classItem) || classItem.status !== "published" || !studentDoc) {
      throw new Error("Class or student is unavailable.");
    }
    if (studentDoc.status !== "active") {
      throw new Error("Student is unavailable for enrollment.");
    }
    if (!resolvedClassEnrollmentOpen(classItem.enrollmentOpen)) {
      throw new Error("Enrollment is closed for this class.");
    }
    await assertStudentSelfServiceEnrollmentAllowed(ctx, studentDoc);
    assertClassVisibleToStudent(classItem, studentDoc);
    if (!(await canManageStudent(ctx, user, student))) {
      throw new Error("Unauthorized");
    }
    if (sessions.length === 0) {
      const existing = await ctx.db
        .query("classSessionSignups")
        .withIndex("byClassStudent", (q) =>
          q.eq("classId", classId).eq("student", student),
        )
        .collect();
      if (!existing.some((signup) => isActiveSessionSignup(signup.status))) {
        throw new Error("Select at least one session.");
      }
    }

    await syncStudentSessionSignups(ctx, {
      classItem,
      student,
      requestedBy: user._id,
      sessionIds: sessions,
      status: "pending",
      preserveEnrolledSelections: true,
    });
  },
});

export const saveMyClassSelections = mutation({
  args: {
    student: v.id("students"),
    recurringClassIds: v.array(v.id("classes")),
    sessionSelections: v.array(classSessionSelectionValidator),
    startDate: v.optional(v.string()),
    endDate: v.optional(v.string()),
  },
  handler: async (
    ctx,
    { student, recurringClassIds, sessionSelections, startDate, endDate },
  ) => {
    const user = await getCurrentUserOrThrow(ctx);
    const studentDoc = await ctx.db.get(student);
    if (
      !studentDoc ||
      studentDoc.status !== "active" ||
      !(await canManageStudent(ctx, user, student))
    ) {
      throw new Error("Student is unavailable for enrollment.");
    }
    await assertStudentSelfServiceEnrollmentAllowed(ctx, studentDoc);

    const uniqueRecurringIds = [...new Set(recurringClassIds)];
    const today = todayValue("America/New_York");
    if (
      uniqueRecurringIds.length === 0 &&
      (startDate !== undefined || endDate !== undefined)
    ) {
      throw new Error(
        "A specific date range only applies to regular tuition classes.",
      );
    }
    validateSpecificEnrollmentDateRange({
      startDate,
      endDate,
      today,
    });
    const sessionIdsByClass = new Map<Id<"classes">, Set<Id<"sessions">>>();
    for (const selection of sessionSelections) {
      const ids = sessionIdsByClass.get(selection.classId) || new Set();
      for (const sessionId of selection.sessionIds) {
        ids.add(sessionId);
      }
      sessionIdsByClass.set(selection.classId, ids);
    }
    if (uniqueRecurringIds.length === 0 && sessionIdsByClass.size === 0) {
      throw new Error("Select at least one class or session.");
    }

    const studentAge = calculateAgeOnDate(
      studentDoc.dateOfBirth,
      todayValue("America/New_York"),
    );
    const recurringPlans = [];
    for (const classId of uniqueRecurringIds) {
      const classItem = await ctx.db.get(classId);
      if (
        !classItem || isClassOnPublicationHold(classItem) ||
        classItem.status !== "published" ||
        resolvedClassEnrollmentMode(classItem.enrollmentMode) !== "standard"
      ) {
        throw new Error("One or more selected classes are unavailable.");
      }
      if (!resolvedClassEnrollmentOpen(classItem.enrollmentOpen)) {
        throw new Error(
          `${classItem.title} is closed to self-service enrollment.`,
        );
      }
      assertClassVisibleToStudent(classItem, studentDoc);
      if (!classMatchesAge(classItem, studentAge)) {
        throw new Error(`${classItem.title} does not match the student's age.`);
      }
      validateSpecificEnrollmentDateRange({
        startDate,
        endDate,
        today,
        classStartDate: classItem.startDate,
        classEndDate: classItem.endDate,
        classTitle: classItem.title,
      });
      const existing = await ctx.db
        .query("classEnrollments")
        .withIndex("byClassStudent", (q) =>
          q.eq("classId", classId).eq("student", student),
        )
        .unique();
      if (
        existing?.status === "enrolled" ||
        existing?.status === "pending" ||
        existing?.status === "waitlisted"
      ) {
        continue;
      }
      if (classItem.capacity !== undefined) {
        const occupied = (
          await ctx.db
            .query("classEnrollments")
            .withIndex("byClass", (q) => q.eq("classId", classId))
            .collect()
        ).filter(
          (enrollment) =>
            enrollment.status === "pending" || enrollment.status === "enrolled",
        ).length;
        if (occupied >= classItem.capacity) {
          throw new Error(`${classItem.title} is currently full.`);
        }
      }
      recurringPlans.push({ classItem, existing });
    }

    const sessionPlans = [];
    for (const [classId, requestedIds] of sessionIdsByClass) {
      const classItem = await ctx.db.get(classId);
      if (
        !classItem || isClassOnPublicationHold(classItem) ||
        classItem.status !== "published" ||
        resolvedClassEnrollmentMode(classItem.enrollmentMode) !== "per_session"
      ) {
        throw new Error(
          "One or more selected session classes are unavailable.",
        );
      }
      if (!resolvedClassEnrollmentOpen(classItem.enrollmentOpen)) {
        throw new Error(
          `${classItem.title} is closed to self-service enrollment.`,
        );
      }
      assertClassVisibleToStudent(classItem, studentDoc);
      if (!classMatchesAge(classItem, studentAge)) {
        throw new Error(`${classItem.title} does not match the student's age.`);
      }
      const existing = await ctx.db
        .query("classSessionSignups")
        .withIndex("byClassStudent", (q) =>
          q.eq("classId", classId).eq("student", student),
        )
        .collect();
      const classToday = todayValue(classItem.timezone);
      const activeExistingIds = (
        await Promise.all(
          existing
            .filter((signup) => isActiveSessionSignup(signup.status))
            .map(async (signup) => ({
              signup,
              session: await ctx.db.get(signup.session),
            })),
        )
      )
        .filter(
          ({ session }) =>
            session &&
            session.active &&
            session.status !== "cancelled" &&
            session.date >= classToday,
        )
        .map(({ signup }) => signup.session);
      const combinedIds = [...new Set([...activeExistingIds, ...requestedIds])];
      await validateSelectedSessions(ctx, classItem, combinedIds);

      if (classItem.capacity !== undefined) {
        const activeExistingSet = new Set(activeExistingIds);
        for (const sessionId of requestedIds) {
          if (activeExistingSet.has(sessionId)) continue;
          const occupied = (
            await ctx.db
              .query("classSessionSignups")
              .withIndex("bySession", (q) => q.eq("session", sessionId))
              .collect()
          ).filter((signup) => occupiesSessionCapacity(signup.status)).length;
          if (occupied >= classItem.capacity) {
            const session = await ctx.db.get(sessionId);
            throw new Error(
              `${session?.date || "A selected session"} is at capacity.`,
            );
          }
        }
      }
      sessionPlans.push({
        classItem,
        combinedIds,
        requestedCount: [...requestedIds].filter(
          (sessionId) => !activeExistingIds.includes(sessionId),
        ).length,
      });
    }

    const now = Date.now();
    for (const { classItem, existing } of recurringPlans) {
      const enrollment = {
        requestedBy: user._id,
        status: "pending" as const,
        startDate: startDate || todayValue(classItem.timezone),
        endDate,
        updatedAt: now,
      };
      let enrollmentId: Id<"classEnrollments">;
      if (existing) {
        await ctx.db.patch(existing._id, enrollment);
        enrollmentId = existing._id;
      } else {
        enrollmentId = await ctx.db.insert("classEnrollments", {
          classId: classItem._id,
          student,
          ...enrollment,
        });
      }
      await notifyAdminsOfPendingEnrollment(ctx, {
        enrollmentId,
        requestedBy: user._id,
        student: studentDoc,
        classItem,
      });
    }
    for (const { classItem, combinedIds } of sessionPlans) {
      await syncStudentSessionSignups(ctx, {
        classItem,
        student,
        requestedBy: user._id,
        sessionIds: combinedIds,
        status: "pending",
        preserveEnrolledSelections: true,
      });
    }

    return {
      recurringRequestCount: recurringPlans.length,
      sessionRequestCount: sessionPlans.reduce(
        (total, plan) => total + plan.requestedCount,
        0,
      ),
      savedAt: now,
    };
  },
});

export const adminListHolidays = query({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    return await ctx.db.query("holidays").collect();
  },
});

export const adminCreateHoliday = mutation({
  args: {
    name: v.string(),
    startDate: v.string(),
    endDate: v.string(),
  },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const holiday = await ctx.db.insert("holidays", args);
    await syncAllGeneratedSessions(ctx);
    return holiday;
  },
});

export const adminUpdateHoliday = mutation({
  args: {
    holiday: v.id("holidays"),
    name: v.string(),
    startDate: v.string(),
    endDate: v.string(),
  },
  handler: async (ctx, { holiday, ...patch }) => {
    await requireAdmin(ctx);
    await ctx.db.patch(holiday, patch);
    await syncAllGeneratedSessions(ctx);
  },
});

export const adminDeleteHoliday = mutation({
  args: { holiday: v.id("holidays") },
  handler: async (ctx, { holiday }) => {
    await requireAdmin(ctx);
    await ctx.db.delete(holiday);
    await syncAllGeneratedSessions(ctx);
  },
});

export const adminListSeasons = query({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const seasons = await ctx.db.query("seasons").collect();

    return await Promise.all(
      seasons
        .sort((a, b) => b.startDate.localeCompare(a.startDate))
        .map(async (season) => ({
          season,
          classCount: (
            await ctx.db
              .query("seasonClasses")
              .withIndex("bySeason", (q) => q.eq("season", season._id))
              .collect()
          ).length,
        })),
    );
  },
});

const seasonFields = {
  name: v.string(),
  slug: v.optional(v.string()),
  startDate: v.string(),
  endDate: v.string(),
};

async function validatedSeasonSlug(
  ctx: MutationCtx,
  value: string | undefined,
  currentSeason?: Id<"seasons">,
) {
  const slug = normalizeCatalogSlug(value);
  if (!slug) return undefined;
  if (!isValidCatalogSlug(slug)) {
    throw new ConvexError(
      "Use lowercase letters, numbers, and single hyphens for the public key.",
    );
  }
  const match = await ctx.db
    .query("seasons")
    .withIndex("bySlug", (q) => q.eq("slug", slug))
    .first();
  if (match && match._id !== currentSeason) {
    throw new ConvexError("Another season already uses this public key.");
  }
  return slug;
}

export const adminCreateSeason = mutation({
  args: seasonFields,
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    validateNamedDateRange(args.name, args.startDate, args.endDate);

    return await ctx.db.insert("seasons", {
      ...args,
      name: args.name.trim(),
      slug: await validatedSeasonSlug(ctx, args.slug),
    });
  },
});

export const adminUpdateSeason = mutation({
  args: {
    season: v.id("seasons"),
    ...seasonFields,
  },
  handler: async (ctx, { season, ...patch }) => {
    await requireAdmin(ctx);
    validateNamedDateRange(patch.name, patch.startDate, patch.endDate);

    const existing = await ctx.db.get(season);
    if (!existing) {
      throw new Error("Season not found.");
    }

    await ctx.db.patch(season, {
      ...patch,
      name: patch.name.trim(),
      // Older callers omit the key. The editor sends an empty string to clear it.
      slug: patch.slug === undefined
        ? existing.slug
        : await validatedSeasonSlug(ctx, patch.slug, season),
    });
  },
});

export const adminDeleteSeason = mutation({
  args: { season: v.id("seasons") },
  handler: async (ctx, { season }) => {
    await requireAdmin(ctx);
    const jobs = await ctx.db.query("classDuplicationJobs")
      .withIndex("byDestination", q => q.eq("destinationSeason", season)).collect();
    if (jobs.some(job => job.status !== "completed")) {
      throw new Error("Finish the duplication into this season before deleting it.");
    }
    const classLinks = await ctx.db
      .query("seasonClasses")
      .withIndex("bySeason", (q) => q.eq("season", season))
      .collect();

    await Promise.all(classLinks.map((link) => ctx.db.delete(link._id)));
    await ctx.db.delete(season);
  },
});

export const adminListAccounts = query({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    return await ctx.db.query("users").collect();
  },
});

export const adminGetAccount = query({
  args: { user: v.id("users") },
  handler: async (ctx, { user }) => {
    await requireAdmin(ctx);
    const account = await ctx.db.get(user);
    if (!account) {
      return null;
    }
    const contacts = await ctx.db
      .query("studentContacts")
      .withIndex("byUser", (q) => q.eq("user", user))
      .collect();

    return {
      account,
      students: await Promise.all(
        contacts.map(async (contact) => {
          const student = await ctx.db.get(contact.student);
          return {
            contact,
            student,
            studentPic: student?.photo
              ? await ctx.storage.getUrl(student.photo)
              : null,
          };
        }),
      ),
    };
  },
});

export const adminGetAccountStatusImpact = query({
  args: {
    user: v.id("users"),
    status: accountStatusValidator,
  },
  handler: async (ctx, { user, status }) => {
    await requireAdmin(ctx);
    const impact = await resolveAccountStatusCascade(ctx, user, status);
    return {
      status,
      householdId: impact.household?._id,
      householdName: impact.household?.name,
      accountCount: impact.targetAccounts.length,
      affectedAccountCount: impact.affectedAccountIds.length,
      studentCount: impact.affectedStudents.length,
      skippedSharedStudentCount: impact.skippedSharedStudentIds.length,
    };
  },
});

export const adminSetAccountStatus = mutation({
  args: {
    user: v.id("users"),
    status: accountStatusValidator,
  },
  handler: async (ctx, { user, status }) => {
    const actor = await requireAdmin(ctx);
    return await applyAccountStatusCascade(ctx, {
      actor,
      userId: user,
      status,
    });
  },
});

export const adminCreateAccountRecord = internalMutation({
  args: {
    firstName: v.string(),
    lastName: v.string(),
    email: v.string(),
    phone: v.optional(v.string()),
    roles: rolesValidator,
  },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);

    const firstName = args.firstName.trim();
    const lastName = args.lastName.trim();
    const email = args.email.trim().toLowerCase();
    if (!firstName || !lastName) {
      throw new Error("First and last name are required.");
    }
    if (!email) {
      throw new Error("Email is required.");
    }
    const roles = normalizeUserRoles(args.roles as UserRole[]);
    if (roles.length === 0) {
      throw new Error("Select at least one role.");
    }

    const existing = (await ctx.db.query("users").collect()).find((user) => {
      const emails = Array.isArray(user.email) ? user.email : [user.email];
      return emails.some(
        (candidate) => candidate?.trim().toLowerCase() === email,
      );
    });
    if (existing) {
      throw new Error("An account with this email already exists.");
    }

    const userId = await ctx.db.insert("users", {
      firstName,
      lastName,
      email,
      phone: args.phone?.trim() || undefined,
      status: "active",
      roles,
      role: highestUserRole(roles),
      onboardingSource: "imported",
    });
    const billingProvisioned = !isWorkforceAccount(roles);
    if (billingProvisioned) {
      await ensureDefaultHouseholdBilling(ctx, {
        userId,
        firstName,
        lastName,
      });
    }
    return { userId, billingProvisioned };
  },
});

export const adminSetUserRoles = mutation({
  args: {
    user: v.id("users"),
    roles: rolesValidator,
  },
  handler: async (ctx, { user, roles: requestedRoles }) => {
    await requireAdmin(ctx);
    const roles = normalizeUserRoles(requestedRoles as UserRole[]);
    if (roles.length === 0) {
      throw new Error("Select at least one role.");
    }
    await ctx.db.patch(user, {
      roles,
      role: highestUserRole(roles),
    });
  },
});

export const adminUpdateAccountNotes = mutation({
  args: {
    user: v.id("users"),
    notes: v.string(),
  },
  handler: async (ctx, { user, notes }) => {
    const actor = await requireAdmin(ctx);
    const account = await ctx.db.get(user);
    if (!account) throw new Error("Account not found.");

    const cleanedNotes = notes.trim();
    if (cleanedNotes.length > 5000) {
      throw new Error("Notes must be 5000 characters or fewer.");
    }

    await ctx.db.patch(user, {
      notes: cleanedNotes || undefined,
    });

    await recordActivityEvent(ctx, {
      entityType: "user",
      entityId: user,
      actorId: actor._id,
      eventType: "account_notes_updated",
      summary: `Updated ${accountDisplayName(account)}'s account notes.`,
      metadata: {
        hasNotes: cleanedNotes.length > 0,
      },
    });

    return { notes: cleanedNotes || undefined };
  },
});

export const adminUpdateAccountRecord = internalMutation({
  args: {
    user: v.id("users"),
    firstName: v.string(),
    lastName: v.string(),
    phone: v.optional(v.string()),
    staffSlug: v.optional(v.string()),
    email: v.string(),
    status: accountStatusValidator,
    roles: rolesValidator,
    groups: v.array(v.id("groups")),
  },
  handler: async (ctx, args) => {
    const actor = await requireAdmin(ctx);
    const account = await ctx.db.get(args.user);
    if (!account) throw new Error("Account not found.");

    const firstName = args.firstName.trim();
    const lastName = args.lastName.trim();
    const phone = args.phone?.trim() || undefined;
    const staffSlug = normalizeCatalogSlug(args.staffSlug);
    const email = args.email.trim().toLowerCase();
    const roles = normalizeUserRoles(args.roles as UserRole[]);
    if (!firstName || firstName.length > 80) {
      throw new Error("First name must be between 1 and 80 characters.");
    }
    if (!lastName || lastName.length > 80) {
      throw new Error("Last name must be between 1 and 80 characters.");
    }
    if (phone && phone.length > 30) {
      throw new Error("Phone number must be 30 characters or fewer.");
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error("Enter a valid email address.");
    }
    if (roles.length === 0) {
      throw new Error("Select at least one role.");
    }
    if (staffSlug && !roles.includes("staff")) {
      throw new Error("Only staff accounts can set a staff page slug.");
    }
    if (staffSlug && !isValidCatalogSlug(staffSlug)) {
      throw new Error(
        "Staff page slug must contain lowercase letters, numbers, and single hyphens only.",
      );
    }

    const [users, passwordAccount, selectedGroups] = await Promise.all([
      ctx.db.query("users").collect(),
      ctx.db
        .query("authAccounts")
        .withIndex("userIdAndProvider", (q) =>
          q.eq("userId", args.user).eq("provider", "password"),
        )
        .unique(),
      Promise.all(args.groups.map((groupId) => ctx.db.get(groupId))),
    ]);
    const validGroupIds = args.groups.filter(
      (_groupId, index) => selectedGroups[index] !== null,
    );
    const duplicateUser = users.some((user) => {
      if (user._id === args.user || !user.email) return false;
      const emails = Array.isArray(user.email) ? user.email : [user.email];
      return emails.some(
        (candidate) => candidate.trim().toLowerCase() === email,
      );
    });
    if (duplicateUser) {
      throw new Error("An account with this email already exists.");
    }
    const duplicateStaffSlug = users.some(
      (user) =>
        user._id !== args.user &&
        staffSlug !== undefined &&
        user.staffSlug === staffSlug,
    );
    if (duplicateStaffSlug) {
      throw new Error("Staff page slug is already in use.");
    }
    const duplicateAuthAccount = await ctx.db
      .query("authAccounts")
      .withIndex("providerAndAccountId", (q) =>
        q.eq("provider", "password").eq("providerAccountId", email),
      )
      .unique();
    if (
      duplicateAuthAccount &&
      duplicateAuthAccount._id !== passwordAccount?._id
    ) {
      throw new Error("An account with this login email already exists.");
    }

    const previousEmail = Array.isArray(account.email)
      ? account.email[0]
      : account.email;
    const emailChanged = previousEmail?.trim().toLowerCase() !== email;
    if (passwordAccount && emailChanged) {
      await ctx.db.patch(passwordAccount._id, {
        providerAccountId: email,
        emailVerified: email,
      });
      const verificationCode = await ctx.db
        .query("authVerificationCodes")
        .withIndex("accountId", (q) => q.eq("accountId", passwordAccount._id))
        .unique();
      if (verificationCode) await ctx.db.delete(verificationCode._id);
    }

    await ctx.db.patch(args.user, {
      firstName,
      lastName,
      phone,
      staffSlug,
      email,
      ...(emailChanged ? { emailVerificationTime: Date.now() } : {}),
      roles,
      role: highestUserRole(roles),
      group: validGroupIds,
    });

    const statusResult =
      resolveAccountStatus(account.status) === args.status
        ? null
        : await applyAccountStatusCascade(ctx, {
            actor,
            userId: args.user,
            status: args.status,
          });

    if (emailChanged) {
      const pendingInvitations = await ctx.db
        .query("accountInvitations")
        .withIndex("byTargetUser", (q) => q.eq("targetUserId", args.user))
        .collect();
      const now = Date.now();
      for (const invitation of pendingInvitations) {
        if (invitation.status === "pending") {
          await ctx.db.patch(invitation._id, {
            status: "superseded",
            supersededAt: now,
          });
        }
      }
    }

    await recordActivityEvent(ctx, {
      entityType: "user",
      entityId: args.user,
      actorId: actor._id,
      eventType: "account_updated",
      summary: `Updated ${firstName} ${lastName}'s account details.`,
      metadata: {
        emailChanged,
        status: args.status,
        roles,
        groupIds: validGroupIds,
        staleGroupIdsRemoved: args.groups.length - validGroupIds.length,
      },
    });
    return {
      previousEmail: previousEmail?.trim().toLowerCase(),
      email,
      emailChanged,
      stripeCustomerId: account.stripeCustomerId,
      hasPasswordAccount: Boolean(passwordAccount),
      statusResult,
    };
  },
});

export const adminListStudents = query({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const students = await ctx.db.query("students").collect();
    return await Promise.all(
      students.map(async (student) => {
        const contacts = await ctx.db
          .query("studentContacts")
          .withIndex("byStudent", (q) => q.eq("student", student._id))
          .collect();
        return { student, contacts };
      }),
    );
  },
});

export const adminListStudentGroups = query({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    return await ctx.db.query("groups").collect();
  },
});

export const adminGetStudent = query({
  args: { student: v.id("students") },
  handler: async (ctx, { student }) => {
    await requireAdmin(ctx);
    const studentDoc = await ctx.db.get(student);
    if (!studentDoc) {
      return null;
    }
    const contacts = await ctx.db
      .query("studentContacts")
      .withIndex("byStudent", (q) => q.eq("student", student))
      .collect();
    const enrollments = await ctx.db
      .query("classEnrollments")
      .withIndex("byStudent", (q) => q.eq("student", student))
      .collect();

    const enrollmentRows = await Promise.all(
      enrollments.map(async (enrollment) => ({
        ...enrollment,
        classItem: await ctx.db.get(enrollment.classId),
        requestedBy: enrollment.requestedBy
          ? await ctx.db.get(enrollment.requestedBy)
          : null,
      })),
    );
    const activityLog = await ctx.db
      .query("activityLog")
      .withIndex("byEntity", (q) =>
        q.eq("entityType", "student").eq("entityId", student),
      )
      .order("desc")
      .take(20);

    const assignments = await getStudentBuddyAssignments(ctx, student);
    const buddies = await Promise.all(
      assignments.map(async (assignment) => {
        const buddyId =
          assignment.student === student ? assignment.buddy : assignment.student;
        const buddy = await ctx.db.get(buddyId);
        return {
          ...assignment,
          buddyId,
          buddyProfile: buddy
            ? {
                firstName: buddy.firstName,
                lastName: buddy.lastName,
                preferredName: buddy.preferredName,
                photoUrl: buddy.photo
                  ? await ctx.storage.getUrl(buddy.photo)
                  : null,
              }
            : null,
        };
      }),
    );

    return {
      student: studentDoc,
      buddies,
      photoUrl: studentDoc.photo
        ? await ctx.storage.getUrl(studentDoc.photo)
        : null,
      contacts: await Promise.all(
        contacts.map(async (contact) => ({
          ...contact,
          user: contact.user ? await ctx.db.get(contact.user) : null,
        })),
      ),
      enrollments: enrollmentRows.sort(compareRowsByClassSchedule),
      activityLog: await Promise.all(
        activityLog.map(async (event) => ({
          ...event,
          actor: event.actorId ? await ctx.db.get(event.actorId) : null,
        })),
      ),
    };
  },
});

export const adminListBuddyCandidates = query({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const students = await ctx.db.query("students").collect();
    return students
      .map((student) => ({
        _id: student._id,
        firstName: student.firstName,
        lastName: student.lastName,
        preferredName: student.preferredName,
        status: student.status,
      }))
      .sort(
        (a, b) =>
          `${a.firstName} ${a.lastName}`.localeCompare(
            `${b.firstName} ${b.lastName}`,
          ) || a._id.localeCompare(b._id),
      );
  },
});

const buddyConnectionArgs = {
  student: v.id("students"),
  buddy: v.id("students"),
  current: v.boolean(),
  year: v.optional(v.string()),
  notes: v.optional(v.string()),
};

async function saveBuddyConnection(
  ctx: MutationCtx,
  args: {
    student: Id<"students">;
    buddy: Id<"students">;
    current: boolean;
    year?: string;
    notes?: string;
    connection?: Id<"buddies">;
  },
) {
  const admin = await requireAdmin(ctx);
  const existing = args.connection ? await ctx.db.get(args.connection) : null;
  if (
    args.connection &&
    (!existing ||
      (existing.student !== args.student && existing.buddy !== args.student))
  ) {
    throw new Error("This connection no longer belongs to the student.");
  }
  if (args.student === args.buddy)
    throw new Error("A student cannot be their own buddy.");
  const [student, buddy] = await Promise.all([
    ctx.db.get(args.student),
    ctx.db.get(args.buddy),
  ]);
  if (!student || !buddy)
    throw new Error("The selected student no longer exists.");
  const year = args.year?.trim() || undefined;
  const notes = args.notes?.trim() || undefined;
  if ((year?.length || 0) > 80)
    throw new Error("Year must be 80 characters or fewer.");
  if ((notes?.length || 0) > 5000)
    throw new Error("Notes must be 5,000 characters or fewer.");
  const oldBuddy = existing
    ? existing.student === args.student
      ? existing.buddy
      : existing.student
    : null;
  // Indexed reads participate in Convex's transaction conflict detection, including
  // simultaneous inserts with the endpoints reversed. Legacy pairs can still be edited.
  if (oldBuddy !== args.buddy) {
    const assignments = await getStudentBuddyAssignments(ctx, args.student);
    if (
      assignments.some(
        (row) =>
          row._id !== args.connection &&
          (row.student === args.buddy || row.buddy === args.buddy),
      )
    ) {
      throw new Error(
        "These students already have a buddy connection. Edit the existing connection instead.",
      );
    }
  }
  const values = {
    student: args.student,
    buddy: args.buddy,
    current: args.current,
    year,
    notes,
  };
  const connection = existing
    ? existing._id
    : await ctx.db.insert("buddies", values);
  if (existing) await ctx.db.patch(existing._id, values);
  const affectedStudents = new Set([
    args.student,
    args.buddy,
    ...(oldBuddy ? [oldBuddy] : []),
  ]);
  for (const affectedStudent of affectedStudents) {
    await recordActivityEvent(ctx, {
      entityType: "student",
      entityId: affectedStudent,
      actorId: admin._id,
      eventType: existing ? "student.buddy.updated" : "student.buddy.created",
      summary: `${existing ? "Updated" : "Added"} buddy connection: ${studentDisplayName(student)} and ${studentDisplayName(buddy)} (${args.current ? "current" : "past"}).`,
      metadata: { connectionId: connection },
    });
  }
  return connection;
}

export const adminCreateBuddyConnection = mutation({
  args: buddyConnectionArgs,
  handler: async (ctx, args) => saveBuddyConnection(ctx, args),
});

export const adminUpdateBuddyConnection = mutation({
  args: { ...buddyConnectionArgs, connection: v.id("buddies") },
  handler: async (ctx, args) => saveBuddyConnection(ctx, args),
});

export const adminGenerateBuddySheetUploadUrl = mutation({
  args: { student: v.id("students") },
  handler: async (ctx, { student }) => {
    await requireAdmin(ctx);
    if (!(await ctx.db.get(student))) throw new Error("Student not found.");
    return await ctx.storage.generateUploadUrl();
  },
});

async function buddySheetIsReferenced(
  ctx: MutationCtx,
  storageId: Id<"_storage">,
) {
  // Cover the schema's file references, including legacy image URL fields, before
  // deleting a replaced sheet. These reads also protect concurrent references.
  const url = await ctx.storage.getUrl(storageId);
  const references = await Promise.all([
    ctx.db
      .query("students")
      .filter((q) =>
        q.or(
          q.eq(q.field("buddySheet"), storageId),
          q.eq(q.field("photo"), storageId),
        ),
      )
      .first(),
    ctx.db
      .query("groups")
      .filter((q) => q.eq(q.field("document"), storageId))
      .first(),
    ctx.db
      .query("documents")
      .filter((q) => q.eq(q.field("document"), storageId))
      .first(),
    ctx.db
      .query("docuBulletins")
      .filter((q) => q.eq(q.field("document"), storageId))
      .first(),
    ctx.db
      .query("users")
      .filter((q) =>
        q.or(q.eq(q.field("image"), storageId), q.eq(q.field("image"), url)),
      )
      .first(),
    ctx.db
      .query("bulletin")
      .filter((q) =>
        q.or(q.eq(q.field("image"), storageId), q.eq(q.field("image"), url)),
      )
      .first(),
  ]);
  return references.some(Boolean);
}

export const adminSaveBuddySheet = mutation({
  args: {
    student: v.id("students"),
    storageId: v.id("_storage"),
    fileName: v.string(),
    expectedStorageId: v.union(v.id("_storage"), v.null()),
  },
  handler: async (ctx, { student, storageId, fileName, expectedStorageId }) => {
    const admin = await requireAdmin(ctx);
    const existing = await ctx.db.get(student);
    if (!existing) throw new Error("Student not found.");
    if ((existing.buddySheet || null) !== expectedStorageId) {
      throw new Error(
        "The buddy sheet changed during upload. Please upload again to replace the latest sheet.",
      );
    }
    const file = await ctx.db.system.get(storageId);
    if (!file) throw new Error("The uploaded file was not found.");
    const error = validateBuddySheetFile({
      type: file.contentType || "",
      size: file.size,
    });
    if (error) throw new Error(error);
    const name = fileName.trim();
    if (!name || name.length > 255)
      throw new Error("Provide a filename of 1–255 characters.");
    await ctx.db.patch(student, {
      buddySheet: storageId,
      buddySheetFileName: name,
    });
    if (
      existing.buddySheet &&
      existing.buddySheet !== storageId &&
      !(await buddySheetIsReferenced(ctx, existing.buddySheet))
    ) {
      await ctx.storage.delete(existing.buddySheet);
    }
    await recordActivityEvent(ctx, {
      entityType: "student",
      entityId: student,
      actorId: admin._id,
      eventType: "student.buddy_sheet.updated",
      summary: "Updated buddy sheet.",
    });
  },
});

export const adminConnectStudentAccount = mutation({
  args: {
    student: v.id("students"),
    user: v.id("users"),
    relationship: v.optional(v.string()),
    canManage: v.boolean(),
    isPrimary: v.boolean(),
  },
  handler: async (
    ctx,
    { student, user, relationship, canManage, isPrimary },
  ) => {
    await requireAdmin(ctx);
    const [studentDoc, account] = await Promise.all([
      ctx.db.get(student),
      ctx.db.get(user),
    ]);
    if (!studentDoc) {
      throw new Error("Student not found.");
    }
    if (!account) {
      throw new Error("Account not found.");
    }

    const contacts = await ctx.db
      .query("studentContacts")
      .withIndex("byStudent", (q) => q.eq("student", student))
      .collect();
    if (contacts.some((contact) => contact.user === user)) {
      throw new Error("This account is already connected to the student.");
    }

    const accountEmails = (
      Array.isArray(account.email) ? account.email : [account.email]
    )
      .filter((email): email is string => Boolean(email))
      .map((email) => email.trim().toLowerCase());
    const matchingInvite = contacts.find(
      (contact) =>
        !contact.user &&
        contact.inviteEmail &&
        accountEmails.includes(contact.inviteEmail.trim().toLowerCase()),
    );
    const nextIsPrimary = isPrimary || matchingInvite?.isPrimary === true;
    if (nextIsPrimary) {
      await Promise.all(
        contacts
          .filter(
            (contact) =>
              contact.isPrimary && contact._id !== matchingInvite?._id,
          )
          .map((contact) => ctx.db.patch(contact._id, { isPrimary: false })),
      );
    }
    const normalizedRelationship = relationship?.trim() || undefined;

    if (matchingInvite) {
      await ctx.db.patch(matchingInvite._id, {
        user,
        inviteEmail: undefined,
        relationship: normalizedRelationship || matchingInvite.relationship,
        canManage,
        isPrimary: nextIsPrimary,
      });
      return matchingInvite._id;
    }

    return await ctx.db.insert("studentContacts", {
      student,
      user,
      relationship: normalizedRelationship,
      canManage,
      isPrimary,
    });
  },
});

export const adminGetStudentAttendanceReport = query({
  args: { student: v.id("students") },
  handler: async (ctx, { student }) => {
    await requireAdmin(ctx);
    const studentDoc = await ctx.db.get(student);
    if (!studentDoc) {
      return null;
    }

    const attendance = await ctx.db
      .query("attendanceRecords")
      .withIndex("byStudent", (q) => q.eq("student", student))
      .collect();

    const attendanceRows = (
      await Promise.all(
        attendance.map(async (record) => {
          const session = await ctx.db.get(record.session);
          if (!session) {
            return null;
          }

          return {
            record,
            session,
            classItem: await ctx.db.get(session.classId),
          };
        }),
      )
    ).filter((row) => row !== null);

    attendanceRows.sort((a, b) => b.session.date.localeCompare(a.session.date));

    return {
      student: studentDoc,
      photoUrl: studentDoc.photo
        ? await ctx.storage.getUrl(studentDoc.photo)
        : null,
      summary: {
        present: attendanceRows.filter((row) => row.record.status === "present")
          .length,
        absent: attendanceRows.filter((row) => row.record.status === "absent")
          .length,
      },
      absences: attendanceRows.filter((row) => row.record.status === "absent"),
    };
  },
});

export const adminCreateStudent = mutation({
  args: {
    firstName: v.string(),
    lastName: v.string(),
    preferredName: v.optional(v.string()),
    dateOfBirth: v.optional(v.string()),
    gender: studentGenderValidator,
    groupId: v.optional(v.id("groups")),
    school: v.string(),
    allergies: v.string(),
    recital: v.boolean(),
    notes: v.optional(v.string()),
    accountUser: v.optional(v.id("users")),
    relationship: v.optional(v.string()),
  },
  handler: async (ctx, { accountUser, relationship, ...studentValues }) => {
    await requireAdmin(ctx);
    if (studentValues.groupId && !(await ctx.db.get(studentValues.groupId))) {
      throw new Error("The selected group no longer exists.");
    }
    if (accountUser && !(await ctx.db.get(accountUser))) {
      throw new Error("The selected account no longer exists.");
    }

    const student = await ctx.db.insert("students", {
      ...studentValues,
      status: "active",
    });
    if (accountUser) {
      await ctx.db.insert("studentContacts", {
        student,
        user: accountUser,
        relationship: relationship?.trim() || undefined,
        canManage: true,
        isPrimary: true,
      });
    }
    return student;
  },
});

export const adminUpdateStudent = mutation({
  args: {
    student: v.id("students"),
    firstName: v.string(),
    lastName: v.string(),
    preferredName: v.optional(v.string()),
    dateOfBirth: v.optional(v.string()),
    gender: studentGenderValidator,
    groupId: v.union(v.id("groups"), v.null()),
    school: v.string(),
    allergies: v.string(),
    recital: v.boolean(),
    photo: v.optional(v.id("_storage")),
    notes: v.optional(v.string()),
    status: studentStatusValidator,
  },
  handler: async (ctx, { student, groupId, ...updates }) => {
    const admin = await requireAdmin(ctx);
    const existing = await ctx.db.get(student);
    if (!existing) {
      throw new Error("Student not found.");
    }
    if (groupId && !(await ctx.db.get(groupId))) {
      throw new Error("The selected group no longer exists.");
    }
    if (requiresStudentStatusConfirmation(existing.status, updates.status)) {
      await cleanupStudentForInactiveStatus(ctx, {
        actorUserId: admin._id,
        student: existing,
      });
    }
    await ctx.db.patch(student, {
      ...updates,
      groupId: groupId ?? undefined,
    });
  },
});

export const adminSetStudentStatus = mutation({
  args: {
    student: v.id("students"),
    status: studentStatusValidator,
  },
  handler: async (ctx, { student, status }) => {
    const actor = await requireAdmin(ctx);
    const existing = await ctx.db.get(student);
    if (!existing) {
      throw new Error("Student not found.");
    }

    if (existing.status === status) {
      return { status };
    }

    if (requiresStudentStatusConfirmation(existing.status, status)) {
      await cleanupStudentForInactiveStatus(ctx, {
        actorUserId: actor._id,
        student: existing,
      });
    }

    await ctx.db.patch(student, { status });
    await recordActivityEvent(ctx, {
      entityType: "student",
      entityId: student,
      actorId: actor._id,
      eventType: "student_status_updated",
      summary: `Marked ${studentDisplayName(existing)} ${status}.`,
      metadata: {
        previousStatus: existing.status,
        status,
      },
    });

    return { status };
  },
});

export const adminUpdateStudentNotes = mutation({
  args: {
    student: v.id("students"),
    notes: v.string(),
  },
  handler: async (ctx, { student, notes }) => {
    const actor = await requireAdmin(ctx);
    const existing = await ctx.db.get(student);
    if (!existing) {
      throw new Error("Student not found.");
    }

    const cleanedNotes = notes.trim();
    if (cleanedNotes.length > 5000) {
      throw new Error("Notes must be 5000 characters or fewer.");
    }

    await ctx.db.patch(student, {
      notes: cleanedNotes || undefined,
    });
    await recordActivityEvent(ctx, {
      entityType: "student",
      entityId: student,
      actorId: actor._id,
      eventType: "student_notes_updated",
      summary: `Updated ${studentDisplayName(existing)}'s student notes.`,
      metadata: {
        hasNotes: cleanedNotes.length > 0,
      },
    });

    return { notes: cleanedNotes || undefined };
  },
});

export const adminEnrollStudentInClass = mutation({
  args: {
    student: v.id("students"),
    classId: v.id("classes"),
    status: enrollmentStatusValidator,
    notes: v.optional(v.string()),
    startDate: v.optional(v.string()),
    endDate: v.optional(v.string()),
    prorateTuition: v.optional(v.boolean()),
  },
  handler: async (
    ctx,
    { student, classId, status, notes, startDate, endDate, prorateTuition },
  ) => {
    const user = await requireAdmin(ctx);
    const studentDoc = await ctx.db.get(student);
    const classItem = await ctx.db.get(classId);
    assertClassCopyComplete(classItem);
    if (!studentDoc || !classItem) {
      throw new Error("Student or class not found");
    }
    if (resolvedClassEnrollmentMode(classItem.enrollmentMode) !== "standard") {
      throw new Error("Choose individual sessions for this class.");
    }
    if (status === "enrolled" && prorateTuition === undefined) {
      throw new Error("Choose whether this enrollment should be prorated.");
    }
    validateEnrollmentDates({ status, startDate, endDate });
    const now = Date.now();

    const existing = await ctx.db
      .query("classEnrollments")
      .withIndex("byClassStudent", (q) =>
        q.eq("classId", classId).eq("student", student),
      )
      .unique();

    if (existing) {
      const wasPending = existing.status === "pending";
      await ctx.db.patch(existing._id, {
        status,
        notes,
        startDate,
        endDate,
        prorateTuition:
          status === "enrolled" ? prorateTuition : existing.prorateTuition,
        updatedAt: now,
      });
      if (status === "pending" && !wasPending) {
        await notifyAdminsOfPendingEnrollment(ctx, {
          enrollmentId: existing._id,
          requestedBy: user._id,
          student: studentDoc,
          classItem,
        });
      } else if (
        wasPending &&
        (status === "enrolled" || status === "waitlisted")
      ) {
        await notifyStudentManagersOfEnrollmentOutcome(ctx, {
          enrollmentId: existing._id,
          actorUserId: user._id,
          outcome: status,
          student: studentDoc,
          classItem,
        });
      }
      return existing._id;
    }

    const enrollmentId = await ctx.db.insert("classEnrollments", {
      classId,
      student,
      requestedBy: user._id,
      status,
      notes,
      startDate,
      endDate,
      prorateTuition,
      updatedAt: now,
    });
    if (status === "pending") {
      await notifyAdminsOfPendingEnrollment(ctx, {
        enrollmentId,
        requestedBy: user._id,
        student: studentDoc,
        classItem,
      });
    }
    return enrollmentId;
  },
});

export const adminSetStudentSessionSignups = mutation({
  args: {
    classId: v.id("classes"),
    student: v.id("students"),
    sessions: v.array(v.id("sessions")),
    status: sessionSignupStatusValidator,
  },
  handler: async (ctx, { classId, student, sessions, status }) => {
    const user = await requireAdmin(ctx);
    const [classItem, studentDoc] = await Promise.all([
      ctx.db.get(classId),
      ctx.db.get(student),
    ]);
    if (!classItem || !studentDoc) {
      throw new Error("Class or student not found.");
    }
    if (status === "cancelled") {
      throw new Error("Remove selected dates to cancel session signups.");
    }
    await syncStudentSessionSignups(ctx, {
      classItem,
      student,
      requestedBy: user._id,
      sessionIds: sessions,
      status,
    });
  },
});

export const adminListClasses = query({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const classes = await ctx.db.query("classes").collect();
    classes.sort(compareClassesBySchedule);
    return await Promise.all(
      classes.map(async (classItem) => {
        const [enrollments, sessions, sessionSignups, seasonLink, instructors] =
          await Promise.all([
            ctx.db
              .query("classEnrollments")
              .withIndex("byClass", (q) => q.eq("classId", classItem._id))
              .collect(),
            ctx.db
              .query("sessions")
              .withIndex("byClass", (q) => q.eq("classId", classItem._id))
              .collect(),
            ctx.db
              .query("classSessionSignups")
              .withIndex("byClass", (q) => q.eq("classId", classItem._id))
              .collect(),
            ctx.db
              .query("seasonClasses")
              .withIndex("byClass", (q) => q.eq("class", classItem._id))
              .first(),
            Promise.all(
              (classItem.assignedStaff || []).map((staffId) =>
                ctx.db.get(staffId),
              ),
            ),
          ]);
        return {
          classItem,
          enrollments,
          sessionSignups,
          sessions,
          instructors: instructors.filter(
            (instructor) => instructor !== null,
          ),
          seasonId: seasonLink?.season,
        };
      }),
    );
  },
});

export const adminPrintClassRosters = query({
  args: {
    seasonId: v.optional(v.id("seasons")),
    group: v.optional(v.union(v.id("groups"), v.literal("none"))),
    titleQuery: v.optional(v.string()),
  },
  handler: async (ctx, filters) => {
    await requireAdmin(ctx);
    const classes = await ctx.db.query("classes").collect();
    classes.sort(compareClassesBySchedule);

    const matchedClasses = (
      await Promise.all(
        classes.map(async (classItem) => {
          const seasonLink = await ctx.db
            .query("seasonClasses")
            .withIndex("byClass", (q) => q.eq("class", classItem._id))
            .first();
          return classMatchesRosterFilters(
            classItem,
            seasonLink?.season,
            filters,
          )
            ? classItem
            : null;
        }),
      )
    ).filter((classItem) => classItem !== null);

    return await Promise.all(
      matchedClasses.map(async (classItem) => {
        const classMode = resolvedClassEnrollmentMode(
          classItem.enrollmentMode,
        );
        const today = todayValue(classItem.timezone);
        const [instructorDocs, enrollmentDocs, signupDocs, trialDocs] =
          await Promise.all([
            Promise.all(
              (classItem.assignedStaff || []).map((staffId) =>
                ctx.db.get(staffId),
              ),
            ),
            classMode === "standard"
              ? ctx.db
                  .query("classEnrollments")
                  .withIndex("byClass", (q) =>
                    q.eq("classId", classItem._id),
                  )
                  .collect()
              : Promise.resolve([]),
            classMode === "per_session"
              ? ctx.db
                  .query("classSessionSignups")
                  .withIndex("byClass", (q) =>
                    q.eq("classId", classItem._id),
                  )
                  .collect()
              : Promise.resolve([]),
            ctx.db
              .query("trialRequests")
              .withIndex("byClass", (q) => q.eq("classId", classItem._id))
              .collect(),
          ]);

        const enrollments = (
          await Promise.all(
            enrollmentDocs
              .filter((enrollment) =>
                isPrintRosterEnrollment(enrollment.status),
              )
              .map(async (enrollment) => {
                const [student, requester] = await Promise.all([
                  ctx.db.get(enrollment.student),
                  enrollment.requestedBy
                    ? ctx.db.get(enrollment.requestedBy)
                    : Promise.resolve(null),
                ]);
                return {
                  id: enrollment._id,
                  studentName: student
                    ? studentDisplayName(student)
                    : "Missing student",
                  status: enrollment.status,
                  prorateTuition: enrollment.prorateTuition,
                  requestedByName: enrollment.requestedBy
                    ? requester
                      ? accountDisplayName(requester) || "Unnamed account"
                      : "Missing account"
                    : "Not set",
                  startDate: enrollment.startDate,
                  endDate: enrollment.endDate,
                };
              }),
          )
        ).sort((left, right) =>
          left.studentName.localeCompare(right.studentName),
        );

        const sessionSignups = (
          await Promise.all(
            signupDocs.map(async (signup) => {
              const [student, session] = await Promise.all([
                ctx.db.get(signup.student),
                ctx.db.get(signup.session),
              ]);
              if (!isPrintRosterSessionSignup(signup, session, today)) {
                return null;
              }
              return {
                id: signup._id,
                sessionId: signup.session,
                studentName: student
                  ? studentDisplayName(student)
                  : "Missing student",
                sessionDate: session?.date,
                status: signup.status,
                unitPriceCents: signup.unitPriceCents,
              };
            }),
          )
        )
          .filter((signup) => signup !== null)
          .sort(
            (left, right) =>
              (left.sessionDate || "9999-99-99").localeCompare(
                right.sessionDate || "9999-99-99",
              ) || left.studentName.localeCompare(right.studentName),
          );

        const trials = (
          await Promise.all(
            trialDocs.map(async (request) => {
              const [student, session] = await Promise.all([
                ctx.db.get(request.studentId),
                ctx.db.get(request.sessionId),
              ]);
              if (!isPrintRosterTrial(request, session, today)) return null;
              return {
                id: request._id,
                studentName: student
                  ? studentDisplayName(student)
                  : "Missing student",
                sessionDate: session?.date,
                status: request.status,
              };
            }),
          )
        )
          .filter((trial) => trial !== null)
          .sort(
            (left, right) =>
              (left.sessionDate || "9999-99-99").localeCompare(
                right.sessionDate || "9999-99-99",
              ) || left.studentName.localeCompare(right.studentName),
          );

        const instructors = instructorDocs.map((instructor) =>
          instructor
            ? accountDisplayName(instructor) || "Unnamed instructor"
            : "Missing instructor",
        );
        const signupCountsBySession = new Map<string, number>();
        for (const signup of sessionSignups) {
          signupCountsBySession.set(
            signup.sessionId,
            (signupCountsBySession.get(signup.sessionId) || 0) + 1,
          );
        }
        const highestSessionCount = Math.max(
          0,
          ...signupCountsBySession.values(),
        );
        const rosterSummary =
          classMode === "per_session"
            ? classItem.capacity === undefined
              ? `${highestSessionCount} max per session`
              : `${highestSessionCount} / ${classItem.capacity} per session`
            : classItem.capacity === undefined
              ? `${enrollments.length}`
              : `${enrollments.length} / ${classItem.capacity}`;

        return {
          classItem: {
            id: classItem._id,
            title: classItem.title,
            status: classItem.status,
            scheduleSummary: classItem.scheduleSummary,
            startDate: classItem.startDate,
            endDate: classItem.endDate,
            location: classItem.location,
            capacity: classItem.capacity,
            enrollmentMode: classMode,
          },
          instructors,
          rosterSummary,
          enrollments,
          sessionSignups,
          trials,
        };
      }),
    );
  },
});

export const adminListAccountInstructorClasses = query({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) => {
    await requireAdmin(ctx);
    const targetUser = await ctx.db.get(userId);
    if (!targetUser) {
      return [];
    }

    const classes = await ctx.db.query("classes").collect();
    const instructorClasses = classes
      .filter((classItem) => classItem.assignedStaff?.includes(userId))
      .sort(compareClassesBySchedule);
    const today = todayValue();

    return await Promise.all(
      instructorClasses.map(async (classItem) => {
        const [enrollments, visibleGroups] = await Promise.all([
          ctx.db
            .query("classEnrollments")
            .withIndex("byClass", (q) => q.eq("classId", classItem._id))
            .collect(),
          Promise.all(
            (classItem.visibleToGroupIds || []).map((groupId) =>
              ctx.db.get(groupId),
            ),
          ),
        ]);
        const currentEnrolledCount = enrollments.filter(
          (enrollment) =>
            enrollment.status === "enrolled" &&
            (!enrollment.startDate || enrollment.startDate <= today) &&
            (!enrollment.endDate || enrollment.endDate >= today),
        ).length;

        return {
          classItem,
          visibleGroups: visibleGroups.filter((group) => group !== null),
          currentEnrolledCount,
        };
      }),
    );
  },
});

export const adminListAccountActivityLog = query({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) => {
    await requireAdmin(ctx);
    const targetUser = await ctx.db.get(userId);
    if (!targetUser) {
      return [];
    }

    const [entityEvents, actorEvents] = await Promise.all([
      ctx.db
        .query("activityLog")
        .withIndex("byEntity", (q) =>
          q.eq("entityType", "user").eq("entityId", userId),
        )
        .order("desc")
        .take(50),
      ctx.db
        .query("activityLog")
        .withIndex("byActor", (q) => q.eq("actorId", userId))
        .order("desc")
        .take(50),
    ]);

    const eventsById = new Map(
      [...entityEvents, ...actorEvents].map((event) => [event._id, event]),
    );
    const events = [...eventsById.values()]
      .sort((left, right) => right._creationTime - left._creationTime)
      .slice(0, 50);

    return await Promise.all(
      events.map(async (event) => ({
        ...event,
        actor: event.actorId ? await ctx.db.get(event.actorId) : null,
      })),
    );
  },
});

export const adminListPendingEnrollments = query({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const pending = await ctx.db
      .query("classEnrollments")
      .withIndex("byStatus", (q) => q.eq("status", "pending"))
      .collect();

    return (
      await Promise.all(
        pending.map(async (enrollment) => {
          const [student, requestedBy, classItem] = await Promise.all([
            ctx.db.get(enrollment.student),
            enrollment.requestedBy
              ? ctx.db.get(enrollment.requestedBy)
              : Promise.resolve(null),
            ctx.db.get(enrollment.classId),
          ]);
          if (!student || !classItem) {
            return null;
          }
          return {
            enrollment,
            student,
            requestedBy,
            classItem,
          };
        }),
      )
    )
      .filter((row) => row !== null)
      .sort(
        (left, right) =>
          right.enrollment._creationTime - left.enrollment._creationTime,
      );
  },
});

export const adminPendingEnrollmentSummary = query({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const pending = await ctx.db
      .query("classEnrollments")
      .withIndex("byStatus", (q) => q.eq("status", "pending"))
      .collect();

    return {
      pendingCount: pending.length,
    };
  },
});

export const adminApplyPendingEnrollmentAction = mutation({
  args: {
    enrollments: v.array(v.id("classEnrollments")),
    action: pendingEnrollmentActionValidator,
  },
  handler: async (ctx, { enrollments, action }) => {
    const admin = await requireAdmin(ctx);
    const uniqueIds = [...new Set(enrollments)];
    if (uniqueIds.length === 0) {
      throw new Error("Select at least one pending enrollment.");
    }

    const rows = await Promise.all(
      uniqueIds.map(async (enrollmentId) => {
        const enrollment = await ctx.db.get(enrollmentId);
        if (!enrollment || enrollment.status !== "pending") {
          throw new Error(
            "One or more enrollment requests are no longer pending.",
          );
        }
        const [student, classItem] = await Promise.all([
          ctx.db.get(enrollment.student),
          ctx.db.get(enrollment.classId),
        ]);
        if (!student || !classItem) {
          throw new Error(
            "One or more enrollment requests reference missing records.",
          );
        }
        return { enrollment, student, classItem };
      }),
    );

    const now = Date.now();
    for (const { enrollment, student, classItem } of rows) {
      if (action === "delete" || action === "decline") {
        const event = buildEnrollmentDeclinedEvent({
          enrollmentId: enrollment._id,
          studentId: student._id,
          studentName: studentDisplayName(student),
          classId: classItem._id,
          className: classItem.title,
          requestedBy: enrollment.requestedBy,
          actorId: admin._id,
          startDate: enrollment.startDate,
          endDate: enrollment.endDate,
        });
        await recordActivityEvent(ctx, {
          ...event,
          actorId: admin._id,
        });
        await notifyStudentManagersOfEnrollmentOutcome(ctx, {
          enrollmentId: enrollment._id,
          actorUserId: admin._id,
          outcome: "rejected",
          student,
          classItem,
        });
        await ctx.db.patch(enrollment._id, {
          status: "declined",
          updatedAt: now,
        });
        continue;
      }

      const nextStatus = action === "enroll" ? "enrolled" : "waitlisted";
      const dates = resolveEnrollmentStatusDates({
        existingStatus: enrollment.status,
        nextStatus,
        existingStartDate: enrollment.startDate,
        existingEndDate: enrollment.endDate,
        today: todayValue(),
      });
      await ctx.db.patch(enrollment._id, {
        status: nextStatus,
        ...dates,
        prorateTuition:
          nextStatus === "enrolled"
            ? (enrollment.prorateTuition ?? true)
            : enrollment.prorateTuition,
        updatedAt: now,
      });
      await notifyStudentManagersOfEnrollmentOutcome(ctx, {
        enrollmentId: enrollment._id,
        actorUserId: admin._id,
        outcome: nextStatus,
        student,
        classItem,
      });
    }

    return { updated: rows.length };
  },
});

export const adminGetClass = query({
  args: { classId: v.id("classes") },
  handler: async (ctx, { classId }) => {
    await requireAdmin(ctx);
    const classItem = await ctx.db.get(classId);
    if (!classItem) {
      return null;
    }
    const sessionItems = await ctx.db
      .query("sessions")
      .withIndex("byClass", (q) => q.eq("classId", classId))
      .collect();
    const seasonLink = await ctx.db
      .query("seasonClasses")
      .withIndex("byClass", (q) => q.eq("class", classId))
      .first();

    const sessions = sessionItems.sort(
      (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
    );

    const instructors = await Promise.all(
      (classItem.assignedStaff ?? []).map((staffId) => ctx.db.get(staffId)),
    );

    return {
      classItem,
      seasonId: seasonLink?.season,
      sessions,
      instructors,
      enrollments: await getEnrollmentRows(ctx, classId),
      sessionSignups: await getSessionSignupRows(ctx, classId),
    };
  },
});

export const adminCreateClass = mutation({
  args: {
    title: v.string(),
    description: v.optional(v.string()),
    marketingCategory: v.optional(v.string()),
    recital: v.optional(v.boolean()),
    team: v.optional(v.boolean()),
    underattended: v.optional(v.boolean()),
    status: classStatusValidator,
    capacity: v.optional(v.number()),
    location: v.optional(v.string()),
    scheduleSummary: v.optional(v.string()),
    minAge: v.optional(v.number()),
    maxAge: v.optional(v.number()),
    startDate: v.optional(v.string()),
    endDate: v.optional(v.string()),
    startTime: v.optional(v.string()),
    endTime: v.optional(v.string()),
    weekdays: v.optional(v.array(weekdayValidator)),
    timezone: v.optional(v.string()),
    assignedStaff: v.optional(v.array(v.id("users"))),
    seasonId: v.optional(v.id("seasons")),
    enrollmentMode: classEnrollmentModeValidator,
    perSessionPriceCents: v.optional(v.number()),
    allowTrials: v.optional(v.boolean()),
    visibleToGroupIds: v.optional(v.array(v.id("groups"))),
  },
  handler: async (ctx, { seasonId, ...args }) => {
    await requireAdmin(ctx);
    validateClassAgeRange(args.minAge, args.maxAge);
    validateClassEnrollmentConfig(
      args.enrollmentMode,
      args.perSessionPriceCents,
    );
    await validateClassVisibilityGroups(ctx, args.visibleToGroupIds);
    const classId = await ctx.db.insert("classes", {
      ...args,
      visibleToGroupIds: normalizeClassVisibilityGroups(args.visibleToGroupIds),
      enrollmentOpen: true,
      timezone: args.timezone || "America/New_York",
      scheduleVersion: 1,
    });
    await setClassSeason(ctx, classId, seasonId);
    const classItem = await ctx.db.get(classId);
    if (classItem) {
      await syncGeneratedSessionsForClass(ctx, classItem);
    }
    return classId;
  },
});

export const adminUpdateClass = mutation({
  args: {
    classId: v.id("classes"),
    title: v.string(),
    description: v.optional(v.string()),
    marketingCategory: v.optional(v.string()),
    recital: v.optional(v.boolean()),
    team: v.optional(v.boolean()),
    underattended: v.optional(v.boolean()),
    status: classStatusValidator,
    capacity: v.optional(v.number()),
    location: v.optional(v.string()),
    scheduleSummary: v.optional(v.string()),
    minAge: v.optional(v.number()),
    maxAge: v.optional(v.number()),
    startDate: v.optional(v.string()),
    endDate: v.optional(v.string()),
    startTime: v.optional(v.string()),
    endTime: v.optional(v.string()),
    weekdays: v.optional(v.array(weekdayValidator)),
    timezone: v.optional(v.string()),
    assignedStaff: v.optional(v.array(v.id("users"))),
    seasonId: v.optional(v.id("seasons")),
    enrollmentMode: classEnrollmentModeValidator,
    perSessionPriceCents: v.optional(v.number()),
    allowTrials: v.optional(v.boolean()),
    visibleToGroupIds: v.optional(v.array(v.id("groups"))),
  },
  handler: async (ctx, { classId, seasonId, ...patch }) => {
    await requireAdmin(ctx);
    validateClassAgeRange(patch.minAge, patch.maxAge);
    validateClassEnrollmentConfig(
      patch.enrollmentMode,
      patch.perSessionPriceCents,
    );
    await validateClassVisibilityGroups(ctx, patch.visibleToGroupIds);
    const existing = await ctx.db.get(classId);
    if (!existing) {
      throw new Error("Class not found.");
    }
    assertClassCopyComplete(existing);
    const [classEnrollments, sessionSignups] = await Promise.all([
      ctx.db
        .query("classEnrollments")
        .withIndex("byClass", (q) => q.eq("classId", classId))
        .collect(),
      ctx.db
        .query("classSessionSignups")
        .withIndex("byClass", (q) => q.eq("classId", classId))
        .collect(),
    ]);
    assertClassModeChangeAllowed({
      currentMode: resolvedClassEnrollmentMode(existing.enrollmentMode),
      nextMode: patch.enrollmentMode,
      hasActiveClassEnrollments: classEnrollments.some((enrollment) =>
        isActiveClassEnrollmentStatus(enrollment.status),
      ),
      hasActiveSessionSignups: sessionSignups.some((signup) =>
        isActiveSessionSignup(signup.status),
      ),
    });
    const scheduleVersion = (existing?.scheduleVersion || 0) + 1;
    await ctx.db.patch(classId, {
      ...patch,
      ...(existing.publicationHold && patch.status === "published" ? { publicationHold: false } : {}),
      visibleToGroupIds: normalizeClassVisibilityGroups(
        patch.visibleToGroupIds,
      ),
      timezone: patch.timezone || "America/New_York",
      scheduleVersion,
    });
    await setClassSeason(ctx, classId, seasonId);
    const classItem = await ctx.db.get(classId);
    if (classItem) {
      await syncGeneratedSessionsForClass(ctx, classItem);
    }
  },
});

export const adminSetClassEnrollmentOpen = mutation({
  args: {
    classId: v.id("classes"),
    enrollmentOpen: v.boolean(),
  },
  handler: async (ctx, { classId, enrollmentOpen }) => {
    await requireAdmin(ctx);
    const classItem = await ctx.db.get(classId);
    assertClassCopyComplete(classItem);
    if (!classItem) {
      throw new Error("Class not found.");
    }
    await ctx.db.patch(classId, { enrollmentOpen });
  },
});

export const adminSetClassAllowTrials = mutation({
  args: {
    classId: v.id("classes"),
    allowTrials: v.boolean(),
  },
  handler: async (ctx, { classId, allowTrials }) => {
    await requireAdmin(ctx);
    const classItem = await ctx.db.get(classId);
    assertClassCopyComplete(classItem);
    if (!classItem) {
      throw new Error("Class not found.");
    }
    await ctx.db.patch(classId, { allowTrials });
  },
});

export const adminGenerateSessionsForClass = mutation({
  args: { classId: v.id("classes") },
  handler: async (ctx, { classId }) => {
    await requireAdmin(ctx);
    const classItem = await ctx.db.get(classId);
    assertClassCopyComplete(classItem);
    if (!classItem) {
      throw new Error("Class not found");
    }
    await syncGeneratedSessionsForClass(ctx, classItem);
  },
});

export const adminCreateSession = mutation({
  args: {
    classId: v.id("classes"),
    date: v.string(),
    active: v.optional(v.boolean()),
    source: v.optional(sessionSourceValidator),
    startTime: v.optional(v.string()),
    endTime: v.optional(v.string()),
    location: v.optional(v.string()),
    assignedStaff: v.optional(v.array(v.id("users"))),
    substitute: v.optional(v.id("users")),
    status: sessionStatusValidator,
  },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    assertClassCopyComplete(await ctx.db.get(args.classId));
    return await ctx.db.insert("sessions", {
      ...args,
      active: args.active ?? true,
      source: args.source || "manual",
      hasManualOverride: true,
    });
  },
});

async function assertSessionTeacherAssignable(
  ctx: QueryCtx | MutationCtx,
  userId: Id<"users"> | null | undefined,
) {
  if (!userId) return;
  const user = await ctx.db.get(userId);
  if (!user || (!hasUserRole(user, "staff") && !hasUserRole(user, "admin"))) {
    throw new Error("Select a staff account for this session.");
  }
}

async function assertSessionTeachersAssignable(
  ctx: QueryCtx | MutationCtx,
  userIds: Id<"users">[] | undefined,
) {
  for (const userId of userIds || []) {
    await assertSessionTeacherAssignable(ctx, userId);
  }
}

export const adminSetSessionActive = mutation({
  args: {
    session: v.id("sessions"),
    active: v.boolean(),
  },
  handler: async (ctx, { session, active }) => {
    await requireAdmin(ctx);
    const sessionDoc = await ctx.db.get(session);
    if (!sessionDoc) throw new Error("Session not found.");
    assertClassCopyComplete(await ctx.db.get(sessionDoc.classId));
    await ctx.db.patch(session, {
      active,
      hasManualOverride: true,
    });
  },
});

export const adminGetClassSession = query({
  args: {
    classId: v.id("classes"),
    session: v.id("sessions"),
  },
  handler: async (ctx, { classId, session }) => {
    await requireAdmin(ctx);
    const sessionDoc = await ctx.db.get(session);
    if (!sessionDoc || sessionDoc.classId !== classId) {
      return null;
    }
    return await getStaffAttendanceSessionRow(ctx, sessionDoc);
  },
});

export const adminSetSessionSubstitute = mutation({
  args: {
    session: v.id("sessions"),
    substitute: v.union(v.id("users"), v.null()),
  },
  handler: async (ctx, { session, substitute }) => {
    await requireAdmin(ctx);
    const sessionDoc = await ctx.db.get(session);
    if (sessionDoc) assertClassCopyComplete(await ctx.db.get(sessionDoc.classId));
    if (!sessionDoc) {
      throw new Error("Session not found.");
    }
    await assertSessionTeacherAssignable(ctx, substitute);
    await ctx.db.patch(session, {
      substitute: substitute ?? undefined,
      hasManualOverride: true,
    });
  },
});

export const adminUpdateSessionDetails = mutation({
  args: {
    session: v.id("sessions"),
    date: v.string(),
    active: v.boolean(),
    source: v.optional(sessionSourceValidator),
    startTime: v.optional(v.string()),
    endTime: v.optional(v.string()),
    location: v.optional(v.string()),
    assignedStaff: v.optional(v.array(v.id("users"))),
    substitute: v.union(v.id("users"), v.null()),
    status: sessionStatusValidator,
  },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const sessionDoc = await ctx.db.get(args.session);
    if (sessionDoc) assertClassCopyComplete(await ctx.db.get(sessionDoc.classId));
    if (!sessionDoc) {
      throw new Error("Session not found.");
    }
    const date = args.date.trim();
    if (!date) {
      throw new Error("Session date is required.");
    }
    if (args.startTime && args.endTime && args.endTime <= args.startTime) {
      throw new Error("End time must be after start time.");
    }
    const assignedStaff = args.assignedStaff?.filter(
      (userId, index, all) => all.indexOf(userId) === index,
    );
    await assertSessionTeachersAssignable(ctx, assignedStaff);
    await assertSessionTeacherAssignable(ctx, args.substitute);

    await ctx.db.patch(args.session, {
      date,
      active: args.active,
      source: args.source ?? sessionDoc.source,
      startTime: args.startTime?.trim() || undefined,
      endTime: args.endTime?.trim() || undefined,
      location: args.location?.trim() || undefined,
      assignedStaff:
        assignedStaff && assignedStaff.length > 0 ? assignedStaff : undefined,
      substitute: args.substitute ?? undefined,
      status: args.status,
      hasManualOverride: true,
    });
  },
});

export const adminUpdateEnrollmentStatus = mutation({
  args: {
    enrollment: v.id("classEnrollments"),
    status: enrollmentStatusValidator,
    endDate: v.optional(v.union(v.string(), v.null())),
    prorateTuition: v.optional(v.boolean()),
  },
  handler: async (ctx, { enrollment, status, endDate, prorateTuition }) => {
    const admin = await requireAdmin(ctx);
    const existing = await ctx.db.get(enrollment);
    if (existing) assertClassCopyComplete(await ctx.db.get(existing.classId));
    if (!existing) {
      throw new Error("Enrollment not found.");
    }
    if (
      status === "enrolled" &&
      existing.status !== "enrolled" &&
      prorateTuition === undefined
    ) {
      throw new Error("Choose whether this enrollment should be prorated.");
    }
    const dates = resolveEnrollmentStatusDates({
      existingStatus: existing.status,
      nextStatus: status,
      existingStartDate: existing.startDate,
      existingEndDate: existing.endDate,
      endDate,
      today: todayValue(),
    });
    const now = Date.now();
    await ctx.db.patch(enrollment, {
      status,
      ...dates,
      prorateTuition:
        status === "enrolled" && prorateTuition !== undefined
          ? prorateTuition
          : existing.prorateTuition,
      updatedAt: now,
    });
    if (
      existing.status === "pending" &&
      (status === "enrolled" || status === "waitlisted")
    ) {
      const [student, classItem] = await Promise.all([
        ctx.db.get(existing.student),
        ctx.db.get(existing.classId),
      ]);
      if (student && classItem) {
        await notifyStudentManagersOfEnrollmentOutcome(ctx, {
          enrollmentId: existing._id,
          actorUserId: admin._id,
          outcome: status,
          student,
          classItem,
        });
      }
    }
  },
});

export const adminUpdateEnrollmentTuitionTreatment = mutation({
  args: {
    enrollment: v.id("classEnrollments"),
    prorateTuition: v.boolean(),
  },
  handler: async (ctx, { enrollment, prorateTuition }) => {
    await requireAdmin(ctx);
    const existing = await ctx.db.get(enrollment);
    if (existing) assertClassCopyComplete(await ctx.db.get(existing.classId));
    if (!existing) {
      throw new Error("Enrollment not found.");
    }
    if (!canEditEnrollmentTuitionTreatment(existing.status)) {
      throw new Error(
        "Tuition treatment can only be changed for enrolled or dropped enrollments.",
      );
    }

    await ctx.db.patch(
      enrollment,
      enrollmentTuitionTreatmentPatch(prorateTuition, Date.now()),
    );
  },
});

export const staffListClasses = query({
  args: { showAll: v.boolean() },
  handler: async (ctx, { showAll }) => {
    const user = await requireStaff(ctx);
    const classes = (await ctx.db.query("classes").collect()).filter(row => !isClassOnPublicationHold(row));
    const visibleClasses = showAll
      ? classes
      : classes.filter((classItem) =>
          classItem.assignedStaff?.includes(user._id),
        );
    visibleClasses.sort(compareClassesBySchedule);

    return await Promise.all(
      visibleClasses.map(async (classItem) => {
        const [enrollments, sessionSignups] = await Promise.all([
          ctx.db
            .query("classEnrollments")
            .withIndex("byClass", (q) => q.eq("classId", classItem._id))
            .collect(),
          ctx.db
            .query("classSessionSignups")
            .withIndex("byClass", (q) => q.eq("classId", classItem._id))
            .collect(),
        ]);
        return { classItem, enrollments, sessionSignups };
      }),
    );
  },
});

export const staffGetClass = query({
  args: { classId: v.id("classes") },
  handler: async (ctx, { classId }) => {
    await requireStaff(ctx);
    const classItem = await ctx.db.get(classId);
    if (!classItem || isClassOnPublicationHold(classItem)) {
      return null;
    }
    const visibleGroups = await Promise.all(
      (classItem.visibleToGroupIds || []).map((groupId) => ctx.db.get(groupId)),
    );

    return {
      classItem,
      visibleGroups: visibleGroups.filter((group) => group !== null),
      enrollments: await getEnrollmentRowsWithStudentContacts(ctx, classId),
    };
  },
});

export const staffListSessionsByDate = query({
  args: {
    date: v.string(),
    showAll: v.boolean(),
  },
  handler: async (ctx, { date, showAll }) => {
    return await staffListSessionsHandler(ctx, {
      date,
      showAll,
      incomplete: false,
    });
  },
});

async function staffListSessionsHandler(
  ctx: QueryCtx,
  {
    date,
    showAll,
    incomplete,
  }: {
    date: string;
    showAll: boolean;
    incomplete: boolean;
  },
) {
  const user = await requireStaff(ctx);
  const today = todayValue();
  const sessions = incomplete
    ? await ctx.db
        .query("sessions")
        .withIndex("byDate", (q) => q.lt("date", today))
        .collect()
    : await ctx.db
        .query("sessions")
        .withIndex("byDate", (q) => q.eq("date", date))
        .collect();
  const activeSessions = sessions.filter((session) => session.active);

  const sessionRows = await getAttendanceSessionSummaryRows(
    ctx,
    activeSessions,
  );

  return sessionRows.filter(
    (row) =>
      matchesStaffAttendanceMode(
        {
          active: row.session.active,
          date: row.session.date,
          enrollmentCount: row.enrollmentCount,
          attendanceCount: row.attendanceCount,
        },
        { date, incomplete, today },
      ) &&
      canViewStaffAttendanceSession({
        isAdmin: isAdmin(user),
        showAll,
        canAccess: canAccessAttendanceSession(user, row),
      }),
  );
}

export const staffListSessions = query({
  args: {
    date: v.string(),
    showAll: v.boolean(),
    incomplete: v.boolean(),
  },
  handler: async (ctx, args) => {
    return await staffListSessionsHandler(ctx, args);
  },
});

export const adminListSessionsByDate = query({
  args: {
    date: v.string(),
  },
  handler: async (ctx, { date }) => {
    await requireAdmin(ctx);
    const sessions = await ctx.db
      .query("sessions")
      .withIndex("byDate", (q) => q.eq("date", date))
      .collect();
    const activeSessions = sessions.filter((session) => session.active);

    return await getAttendanceSessionSummaryRows(ctx, activeSessions);
  },
});

export const listUnmarkedAttendance = query({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const today = todayValue();
    const sessions = await ctx.db
      .query("sessions")
      .withIndex("byDate", (q) => q.lt("date", today))
      .collect();
    const activeSessions = sessions.filter((session) => session.active);
    const sessionRows = await getAttendanceSessionSummaryRows(
      ctx,
      activeSessions,
    );

    return sessionRows.filter(
      (row) => row.enrollmentCount !== row.attendanceCount,
    );
  },
});

export const sendIncompleteAttendanceReminders = internalMutation({
  args: {
    now: v.optional(v.number()),
  },
  handler: async (ctx, { now }) => {
    const timestamp = now ?? Date.now();
    const current = new Date(timestamp);
    if (!isWeekdayIncompleteAttendanceSweepTime(current)) {
      return {
        skipped: true,
        reason: "outside-reminder-window",
        notificationCount: 0,
      };
    }

    const { date: today, minutesSinceMidnight } = zonedDateTimeParts(current);
    const sessions = (
      await ctx.db
        .query("sessions")
        .withIndex("byDate", (q) => q.lte("date", today))
        .collect()
    ).filter(
      (session) => session.active && session.status !== "cancelled",
    );
    const classIds = [...new Set(sessions.map((session) => session.classId))];
    const classItems = new Map(
      (
        await Promise.all(
          classIds.map(async (classId) => [classId, await ctx.db.get(classId)] as const),
        )
      ).filter(
        (entry): entry is readonly [Id<"classes">, Doc<"classes">] =>
          entry[1] !== null && !isClassOnPublicationHold(entry[1]),
      ),
    );
    const enrollmentsByClass = new Map(
      await Promise.all(
        [...classItems.keys()].map(async (classId) => [
          classId,
          await ctx.db
            .query("classEnrollments")
            .withIndex("byClass", (q) => q.eq("classId", classId))
            .collect(),
        ] as const),
      ),
    );
    const sessionData = await Promise.all(
      sessions.filter((session) => classItems.has(session.classId)).map(async (session) => {
        const [signups, addedStudents, attendance] = await Promise.all([
          ctx.db
            .query("classSessionSignups")
            .withIndex("bySession", (q) => q.eq("session", session._id))
            .collect(),
          ctx.db
            .query("sessionStudents")
            .withIndex("bySession", (q) => q.eq("session", session._id))
            .collect(),
          ctx.db
            .query("attendanceRecords")
            .withIndex("bySession", (q) => q.eq("session", session._id))
            .collect(),
        ]);
        return { session, signups, addedStudents, attendance };
      }),
    );
    const studentIds = new Set<Id<"students">>();
    for (const enrollments of enrollmentsByClass.values()) {
      for (const enrollment of enrollments) {
        studentIds.add(enrollment.student);
      }
    }
    for (const row of sessionData) {
      for (const signup of row.signups) studentIds.add(signup.student);
      for (const addedStudent of row.addedStudents) {
        studentIds.add(addedStudent.student);
      }
    }
    const students = new Map(
      (
        await Promise.all(
          [...studentIds].map(async (studentId) => [
            studentId,
            await ctx.db.get(studentId),
          ] as const),
        )
      ).filter(
        (entry): entry is readonly [Id<"students">, Doc<"students">] =>
          entry[1] !== null,
      ),
    );

    const eligibleRows = sessionData.flatMap((row) => {
      const classItem = classItems.get(row.session.classId);
      if (!classItem) return [];
      const rosterStudentIds = new Set<Id<"students">>();
      const perSession =
        resolvedClassEnrollmentMode(classItem.enrollmentMode) === "per_session";
      if (!perSession) {
        for (const enrollment of enrollmentsByClass.get(classItem._id) || []) {
          if (
            isAttendanceEnrollmentExpectedOnDate(
              enrollment,
              students.get(enrollment.student)?.status,
              row.session.date,
            )
          ) {
            rosterStudentIds.add(enrollment.student);
          }
        }
      }
      for (const signup of row.signups) {
        if (
          (perSession || signup.trialRequestId !== undefined) &&
          (signup.status === "enrolled" || signup.status === "pending") &&
          students.get(signup.student)?.status === "active"
        ) {
          rosterStudentIds.add(signup.student);
        }
      }
      for (const addedStudent of row.addedStudents) {
        if (students.has(addedStudent.student)) {
          rosterStudentIds.add(addedStudent.student);
        }
      }
      const enrollmentCount = rosterStudentIds.size;
      const attendanceCount = countRosterAttendance(
        row.attendance.map((record) => record.student),
        rosterStudentIds,
      );
      if (
        !isIncompleteAttendanceReminderEligible(
          {
            active: row.session.active,
            date: row.session.date,
            status: row.session.status,
            endTime: row.session.endTime,
            enrollmentCount,
            attendanceCount,
          },
          { today, minutesSinceMidnight },
        )
      ) {
        return [];
      }
      return [{ ...row, classItem, enrollmentCount, attendanceCount }];
    });

    const recipientIds = new Set<Id<"users">>();
    for (const row of eligibleRows) {
      for (const recipientId of attendanceReminderRecipientIds({
        sessionAssignedStaff: row.session.assignedStaff,
        sessionSubstitute: row.session.substitute,
        classAssignedStaff: row.classItem.assignedStaff,
      }) as Id<"users">[]) {
        recipientIds.add(recipientId);
      }
    }
    const activeRecipientIds = new Set(
      (
        await Promise.all(
          [...recipientIds].map(async (recipientId) => {
            const user = await ctx.db.get(recipientId);
            return user &&
              resolveAccountStatus(user.status) === "active" &&
              (hasUserRole(user, "staff") || hasUserRole(user, "admin"))
              ? user._id
              : null;
          }),
        )
      ).filter((userId): userId is Id<"users"> => userId !== null),
    );

    let notificationCount = 0;
    for (const row of eligibleRows) {
      const recipients = (attendanceReminderRecipientIds({
        sessionAssignedStaff: row.session.assignedStaff,
        sessionSubstitute: row.session.substitute,
        classAssignedStaff: row.classItem.assignedStaff,
      }) as Id<"users">[]).filter((recipientId) =>
        activeRecipientIds.has(recipientId),
      );

      if (recipients.length === 0) continue;

      const notificationIds = await createNotifications(ctx, {
        recipientUserIds: recipients,
        createdAt: timestamp,
        event: incompleteAttendanceNotification({
          sessionId: row.session._id,
          classId: row.classItem._id,
          className: row.classItem.title || "Class",
          sessionDate: row.session.date,
          attendanceCount: row.attendanceCount,
          enrollmentCount: row.enrollmentCount,
        }),
      });
      notificationCount += notificationIds.length;
    }

    return {
      skipped: false,
      notificationCount,
    };
  },
});

export const staffGetAttendanceSession = query({
  args: {
    session: v.id("sessions"),
  },
  handler: async (ctx, { session }) => {
    await requireStaff(ctx);
    const sessionDoc = await ctx.db.get(session);
    if (!sessionDoc || !sessionDoc.active) {
      return null;
    }
    if (isClassOnPublicationHold(await ctx.db.get(sessionDoc.classId))) return null;
    return await getStaffAttendanceSessionRow(ctx, sessionDoc);
  },
});

async function getSessionForAttendanceChange(ctx: QueryCtx, session: Id<"sessions">) {
  const sessionDoc = await ctx.db.get(session);
  if (sessionDoc && isClassOnPublicationHold(await ctx.db.get(sessionDoc.classId))) {
    throw new Error("Publish this copied class before recording attendance.");
  }
  return sessionDoc;
}

export const markAttendance = mutation({
  args: {
    session: v.id("sessions"),
    student: v.id("students"),
    status: attendanceStatusValidator,
    notes: v.optional(v.string()),
  },
  handler: async (ctx, { session, student, status, notes }) => {
    const user = await requireStaff(ctx);
    const sessionDoc = await getSessionForAttendanceChange(ctx, session);
    if (!sessionDoc) {
      throw new Error("Session not found");
    }

    const existing = await ctx.db
      .query("attendanceRecords")
      .withIndex("bySessionStudent", (q) =>
        q.eq("session", session).eq("student", student),
      )
      .unique();

    const patch = {
      status,
      notes,
      ...(status === "absent" ? {} : { reason: undefined }),
      markedBy: user._id,
      markedAt: Date.now(),
    };

    if (existing) {
      await ctx.db.patch(existing._id, patch);
      return existing._id;
    }

    return await ctx.db.insert("attendanceRecords", {
      session,
      student,
      ...patch,
    });
  },
});

export const updateAttendanceReason = mutation({
  args: {
    session: v.id("sessions"),
    student: v.id("students"),
    reason: v.optional(attendanceReasonValidator),
  },
  handler: async (ctx, { session, student, reason }) => {
    const user = await requireStaff(ctx);
    const sessionDoc = await getSessionForAttendanceChange(ctx, session);
    if (!sessionDoc) {
      throw new Error("Session not found");
    }

    const attendance = await ctx.db
      .query("attendanceRecords")
      .withIndex("bySessionStudent", (q) =>
        q.eq("session", session).eq("student", student),
      )
      .unique();

    if (!attendance || attendance.status !== "absent") {
      throw new Error("An absence reason requires an absent attendance mark.");
    }

    await ctx.db.patch(attendance._id, {
      reason,
      markedBy: user._id,
      markedAt: Date.now(),
    });
  },
});

export const clearAttendance = mutation({
  args: {
    session: v.id("sessions"),
    student: v.id("students"),
  },
  handler: async (ctx, { session, student }) => {
    await requireStaff(ctx);
    const sessionDoc = await getSessionForAttendanceChange(ctx, session);
    if (!sessionDoc) {
      throw new Error("Session not found");
    }

    const existing = await ctx.db
      .query("attendanceRecords")
      .withIndex("bySessionStudent", (q) =>
        q.eq("session", session).eq("student", student),
      )
      .unique();

    if (existing) {
      await ctx.db.delete(existing._id);
    }
  },
});

export const addStudentToSession = mutation({
  args: {
    session: v.id("sessions"),
    student: v.id("students"),
  },
  handler: async (ctx, { session, student }) => {
    const user = await requireStaff(ctx);
    const sessionDoc = await getSessionForAttendanceChange(ctx, session);
    const studentDoc = await ctx.db.get(student);
    if (!sessionDoc || !studentDoc) {
      throw new Error("Session or student not found");
    }

    const enrollment = await ctx.db
      .query("classEnrollments")
      .withIndex("byClassStudent", (q) =>
        q.eq("classId", sessionDoc.classId).eq("student", student),
      )
      .unique();
    const classItem = await ctx.db.get(sessionDoc.classId);
    const signup = await ctx.db
      .query("classSessionSignups")
      .withIndex("bySessionStudent", (q) =>
        q.eq("session", session).eq("student", student),
      )
      .unique();
    const alreadyExpected =
      signup?.trialRequestId !== undefined &&
      (signup.status === "enrolled" || signup.status === "pending")
        ? true
        : resolvedClassEnrollmentMode(classItem?.enrollmentMode) ===
            "per_session"
          ? signup?.status === "enrolled" || signup?.status === "pending"
          : !!enrollment &&
            (enrollment.status === "enrolled" ||
              enrollment.status === "pending") &&
            isDateBetween(
              sessionDoc.date,
              enrollment.startDate,
              enrollment.endDate,
            );
    if (alreadyExpected) {
      return null;
    }

    const existing = await ctx.db
      .query("sessionStudents")
      .withIndex("bySessionStudent", (q) =>
        q.eq("session", session).eq("student", student),
      )
      .unique();
    if (existing) {
      return existing._id;
    }

    return await ctx.db.insert("sessionStudents", {
      session,
      student,
      addedBy: user._id,
      addedAt: Date.now(),
    });
  },
});

export const removeStudentFromSession = mutation({
  args: {
    session: v.id("sessions"),
    student: v.id("students"),
  },
  handler: async (ctx, { session, student }) => {
    await requireStaff(ctx);
    const sessionDoc = await getSessionForAttendanceChange(ctx, session);
    if (!sessionDoc) {
      throw new Error("Session not found");
    }

    const sessionStudent = await ctx.db
      .query("sessionStudents")
      .withIndex("bySessionStudent", (q) =>
        q.eq("session", session).eq("student", student),
      )
      .unique();
    if (!sessionStudent) {
      throw new Error("Only students added to this session can be removed.");
    }

    const attendance = await ctx.db
      .query("attendanceRecords")
      .withIndex("bySessionStudent", (q) =>
        q.eq("session", session).eq("student", student),
      )
      .unique();
    if (attendance) {
      await ctx.db.delete(attendance._id);
    }

    await ctx.db.delete(sessionStudent._id);
  },
});

export const markSessionPresent = mutation({
  args: {
    session: v.id("sessions"),
  },
  handler: async (ctx, { session }) => {
    const user = await requireStaff(ctx);
    const sessionDoc = await getSessionForAttendanceChange(ctx, session);
    if (!sessionDoc) {
      throw new Error("Session not found");
    }

    const classItem = await ctx.db.get(sessionDoc.classId);
    const classMode = resolvedClassEnrollmentMode(classItem?.enrollmentMode);
    const rosterStudentIds = new Set<Id<"students">>();
    if (classMode === "per_session") {
      const signups = await ctx.db
        .query("classSessionSignups")
        .withIndex("bySession", (q) => q.eq("session", session))
        .collect();
      for (const signup of signups) {
        if (signup.status === "enrolled" || signup.status === "pending") {
          rosterStudentIds.add(signup.student);
        }
      }
    } else {
      const enrollments = await ctx.db
        .query("classEnrollments")
        .withIndex("byClass", (q) => q.eq("classId", sessionDoc.classId))
        .collect();
      const enrollmentStudents = new Map(
        await Promise.all(
          [...new Set(enrollments.map((enrollment) => enrollment.student))].map(
            async (studentId) => [studentId, await ctx.db.get(studentId)] as const,
          ),
        ),
      );
      for (const enrollment of enrollments) {
        if (
          isAttendanceEnrollmentExpectedOnDate(
            enrollment,
            enrollmentStudents.get(enrollment.student)?.status,
            sessionDoc.date,
          )
        ) {
          rosterStudentIds.add(enrollment.student);
        }
      }
      const trialSignups = await ctx.db
        .query("classSessionSignups")
        .withIndex("bySession", (q) => q.eq("session", session))
        .collect();
      for (const signup of trialSignups) {
        if (
          signup.trialRequestId !== undefined &&
          (signup.status === "enrolled" || signup.status === "pending")
        ) {
          rosterStudentIds.add(signup.student);
        }
      }
    }
    const sessionStudents = await ctx.db
      .query("sessionStudents")
      .withIndex("bySession", (q) => q.eq("session", session))
      .collect();
    for (const sessionStudent of sessionStudents) {
      rosterStudentIds.add(sessionStudent.student);
    }

    await Promise.all(
      Array.from(rosterStudentIds).map(async (student) => {
        const existing = await ctx.db
          .query("attendanceRecords")
          .withIndex("bySessionStudent", (q) =>
            q.eq("session", session).eq("student", student),
          )
          .unique();
        const patch = {
          status: "present" as const,
          reason: undefined,
          markedBy: user._id,
          markedAt: Date.now(),
        };

        if (existing) {
          await ctx.db.patch(existing._id, patch);
          return;
        }

        await ctx.db.insert("attendanceRecords", {
          session,
          student,
          ...patch,
        });
      }),
    );
  },
});
