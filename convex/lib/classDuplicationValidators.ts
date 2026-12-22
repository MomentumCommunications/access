import { v } from "convex/values";

// An explicit allowlist prevents historical/operational state from being copied.
export const copiedClassFields = {
  title: v.string(),
  description: v.optional(v.string()),
  marketingCategory: v.optional(v.string()),
  recital: v.optional(v.boolean()),
  team: v.optional(v.boolean()),
  capacity: v.optional(v.number()),
  location: v.optional(v.string()),
  scheduleSummary: v.optional(v.string()),
  minAge: v.optional(v.number()),
  maxAge: v.optional(v.number()),
  startTime: v.optional(v.string()),
  endTime: v.optional(v.string()),
  weekdays: v.optional(
    v.array(
      v.union(
        v.literal("sunday"),
        v.literal("monday"),
        v.literal("tuesday"),
        v.literal("wednesday"),
        v.literal("thursday"),
        v.literal("friday"),
        v.literal("saturday"),
      ),
    ),
  ),
  timezone: v.optional(v.string()),
  assignedStaff: v.optional(v.array(v.id("users"))),
  enrollmentMode: v.optional(
    v.union(v.literal("standard"), v.literal("per_session")),
  ),
  perSessionPriceCents: v.optional(v.number()),
  enrollmentOpen: v.optional(v.boolean()),
  allowTrials: v.optional(v.boolean()),
  visibleToGroupIds: v.optional(v.array(v.id("groups"))),
};
export const copiedClassValidator = v.object(copiedClassFields);
export const duplicationDestination = v.union(
  v.object({ seasonId: v.id("seasons") }),
  v.object({ name: v.string(), startDate: v.string(), endDate: v.string() }),
);
export const duplicationInputs = {
  sourceSeasonId: v.id("seasons"),
  destination: duplicationDestination,
  classIds: v.array(v.id("classes")),
  rosterDate: v.string(),
  copyEnrollments: v.boolean(),
  prorateTuition: v.optional(v.boolean()),
};
