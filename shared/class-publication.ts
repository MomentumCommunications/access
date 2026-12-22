/** Copied classes are preparation work until their first publication. */
export function isClassOnPublicationHold(
  value:
    | { publicationHold?: boolean; duplicationInProgress?: boolean }
    | null
    | undefined,
) {
  return !!(value?.publicationHold || value?.duplicationInProgress);
}

export function assertClassCopyComplete(
  value: { duplicationInProgress?: boolean } | null | undefined,
) {
  if (value?.duplicationInProgress) {
    throw new Error(
      "This class is still being copied. Open duplication progress before making changes.",
    );
  }
}

export function defaultRosterDate(today: string, start: string, end: string) {
  return today < start ? start : today > end ? end : today;
}

export function isRolloverEnrollmentEligible(
  enrollment: { status: string; startDate?: string; endDate?: string },
  studentStatus: string | undefined,
  sourceClass: {
    startDate?: string;
    endDate?: string;
    enrollmentMode?: string;
  },
  date: string,
) {
  return (
    studentStatus === "active" &&
    enrollment.status === "enrolled" &&
    sourceClass.enrollmentMode !== "per_session" &&
    [enrollment.startDate, sourceClass.startDate].every(
      (start) => !start || start <= date,
    ) &&
    [enrollment.endDate, sourceClass.endDate].every(
      (end) => !end || end >= date,
    )
  );
}
