import { useEffect, useState } from "react";
import { useConvexQuery, useConvexMutation } from "@convex-dev/react-query";
import { useConvex } from "convex/react";
import { ConvexError } from "convex/values";
import { zonedDateTimeParts } from "../../../../shared/staff-attendance";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { api } from "convex/_generated/api";
import type { Id } from "convex/_generated/dataModel";
import type {
  ApiFromModules,
  FunctionArgs,
  FunctionReturnType,
} from "convex/server";
import { z } from "zod";
import { defaultRosterDate } from "../../../../shared/class-publication";
import { RoleGate } from "~/components/role-gate";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";

export const Route = createFileRoute("/_app/admin/classes/duplicate")({
  validateSearch: z.object({
    source: z.string().optional(),
    job: z.string().optional(),
  }),
  component: DuplicateClassesPage,
});
type DuplicationApi = ApiFromModules<{
  duplication: typeof import("convex/classDuplication");
}>["duplication"];
const duplicationApi = api.classDuplication as DuplicationApi;
type Review = FunctionReturnType<DuplicationApi["preview"]>;
type CopyInputs = FunctionArgs<DuplicationApi["preview"]>;
function errorMessage(err: unknown, fallback: string) {
  return err instanceof ConvexError && typeof err.data === "string"
    ? err.data
    : fallback;
}
type SourceClass = FunctionReturnType<
  DuplicationApi["options"]
>["classes"][number];
function ExistingCopyLink({ row }: { row: SourceClass }) {
  return row.copiedClassId ? (
    <Link
      className="underline"
      to="/admin/classes/$classId"
      params={{ classId: row.copiedClassId }}
    >
      Open class
    </Link>
  ) : (
    <Link
      className="underline"
      to="/admin/classes/duplicate"
      search={{ job: row.jobId }}
    >
      Open progress
    </Link>
  );
}
function ErrorMessage({ message }: { message: string }) {
  return message ? (
    <p
      role="alert"
      className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive whitespace-pre-wrap"
    >
      {message}
    </p>
  ) : null;
}
function CopyProgress({ job }: { job: Id<"classDuplicationJobs"> }) {
  const navigate = useNavigate();
  const progress = useConvexQuery(duplicationApi.progress, { job });
  const retry = useConvexMutation(duplicationApi.retry);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (progress?.status === "completed")
      void navigate({
        to: "/admin/classes",
        search: { season: progress.destinationSeason },
        replace: true,
      });
  }, [progress?.status, progress?.destinationSeason, navigate]);
  if (progress === undefined) return <Spinner className="size-5" />;
  if (!progress) return <p role="alert">Duplication job not found.</p>;
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          {progress.status === "failed" ? "Copy paused" : "Copying classes"}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p aria-live="polite">
          {progress.completed} of {progress.total} classes complete. You can
          leave this page and return using this same link or Recent
          duplications.
        </p>
        <progress
          className="w-full h-3"
          value={progress.completed}
          max={progress.total}
          aria-label="Classes copied"
        />
        <p className="text-sm text-muted-foreground">
          Copied classes remain drafts. Publish each class after reviewing its
          schedule and roster.
        </p>
        <ul className="divide-y">
          {progress.classes.map((item, index) => (
            <li
              key={index}
              className="py-3 flex flex-wrap justify-between gap-2"
            >
              <span>
                {item.classId && item.complete ? (
                  <Link
                    className="underline"
                    to="/admin/classes/$classId"
                    params={{ classId: item.classId }}
                  >
                    {item.title}
                  </Link>
                ) : (
                  item.title
                )}
              </span>
              <span className="text-sm text-muted-foreground">
                {item.enrollments}/{item.totalEnrollments} enrollments ·{" "}
                {item.lessons}/{item.totalLessons} lessons
                {item.complete ? " · Complete" : ""}
              </span>
            </li>
          ))}
        </ul>
        <ErrorMessage message={error || progress.error || ""} />
        <Button
          variant="outline"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError("");
            try {
              await retry({ job });
            } catch (err) {
              setError(errorMessage(err, "Could not resume copying."));
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "Resuming…" : "Resume / retry"}
        </Button>
        <p className="text-xs text-muted-foreground">
          If progress has stopped, retry after two minutes. Completed work will
          be preserved.
        </p>
      </CardContent>
    </Card>
  );
}
function DuplicateClassesPage() {
  const { source: initialSource, job } = Route.useSearch();
  return (
    <RoleGate allow="admin">
      <main className="mx-auto flex w-full max-w-4xl flex-col gap-4 p-4 lg:p-8">
        <Button asChild variant="ghost" className="self-start -ml-3">
          <Link to="/admin/classes">Back to Classes</Link>
        </Button>
        <div>
          <h1 className="text-3xl font-bold">Duplicate Classes</h1>
          <p className="text-muted-foreground mt-1">
            Prepare another season’s classes and student rosters.
          </p>
        </div>
        {job ? (
          <CopyProgress key={job} job={job as Id<"classDuplicationJobs">} />
        ) : (
          <CopyWizard initialSource={initialSource} />
        )}
      </main>
    </RoleGate>
  );
}
function CopyWizard({ initialSource }: { initialSource?: string }) {
  const client = useConvex();
  const navigate = useNavigate();
  const start = useConvexMutation(duplicationApi.start);
  const [source, setSource] = useState(initialSource || "");
  const [destination, setDestination] = useState("new");
  const [name, setName] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [selected, setSelected] = useState<string[] | null>(null);
  const [rosterDate, setRosterDate] = useState<string | null>(null);
  const [copyEnrollments, setCopyEnrollments] = useState(true);
  const [tuition, setTuition] = useState("");
  const [step, setStep] = useState(1);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [confirmed, setConfirmed] = useState<{
    inputs: CopyInputs;
    token: string;
  } | null>(null);
  const options = useConvexQuery(duplicationApi.options, {
    sourceSeasonId: source ? (source as Id<"seasons">) : undefined,
    destinationSeasonId:
      destination === "new" ? undefined : (destination as Id<"seasons">),
  });
  const sourceSeason = options?.seasons.find((season) => season._id === source);
  const targetSeason = options?.seasons.find(
    (season) => season._id === destination,
  );
  const eligibleClasses =
    options?.classes.filter((row) => !row.busy && !row.jobId) || [];
  const selection = (
    selected ??
    eligibleClasses
      .filter((row) => row.status !== "archived")
      .map((row) => row.id)
  ).filter((id) => eligibleClasses.some((row) => row.id === id));
  const reservedClasses = options?.classes.filter((row) => row.jobId) ?? [];
  const defaultDate = sourceSeason
    ? defaultRosterDate(
        zonedDateTimeParts(new Date()).date,
        sourceSeason.startDate,
        sourceSeason.endDate,
      )
    : "";
  const effectiveRosterDate = copyEnrollments
    ? (rosterDate ?? defaultDate)
    : defaultDate;
  const invalidRosterDate =
    copyEnrollments &&
    (!sourceSeason ||
      effectiveRosterDate < sourceSeason.startDate ||
      effectiveRosterDate > sourceSeason.endDate);
  const destinationValid =
    destination === "new"
      ? name.trim() && startDate && endDate && startDate <= endDate
      : !!targetSeason && destination !== source;
  async function loadReview() {
    setError("");
    setBusy(true);
    const inputs: CopyInputs = {
      sourceSeasonId: source as Id<"seasons">,
      destination:
        destination === "new"
          ? { name: name.trim(), startDate, endDate }
          : { seasonId: destination as Id<"seasons"> },
      classIds: selection as Id<"classes">[],
      rosterDate: effectiveRosterDate,
      copyEnrollments,
      ...(copyEnrollments ? { prorateTuition: tuition === "prorate" } : {}),
    };
    try {
      const next = await client.query(duplicationApi.preview, inputs);
      setConfirmed({ inputs, token: crypto.randomUUID() });
      setReview(next);
      setStep(4);
    } catch (err) {
      setError(errorMessage(err, "Could not prepare the review."));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <ol
        className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-sm"
        aria-label="Duplication steps"
      >
        {["Source classes", "Destination", "Enrollments", "Review"].map(
          (label, index) => (
            <li
              key={label}
              aria-current={step === index + 1 ? "step" : undefined}
              className={`rounded-md border px-3 py-2 ${step === index + 1 ? "border-primary bg-primary/5 font-medium" : "text-muted-foreground"}`}
            >
              {index + 1}. {label}
            </li>
          ),
        )}
      </ol>
      <Card>
        <CardHeader>
          <CardTitle>
            {
              [
                "Choose classes to copy",
                "Choose the destination season",
                "Choose enrollment options",
                "Review duplication",
              ][step - 1]
            }
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          {options === undefined ? (
            <Spinner className="size-5" />
          ) : (
            <>
              {step === 1 && (
                <>
                  <div className="space-y-2">
                    <Label htmlFor="source-season">Source season</Label>
                    <Select
                      value={source}
                      onValueChange={(value) => {
                        setSource(value);
                        setSelected(null);
                        setRosterDate(null);
                        if (destination === value) setDestination("new");
                        setError("");
                      }}
                    >
                      <SelectTrigger id="source-season" className="w-full">
                        <SelectValue placeholder="Choose a season" />
                      </SelectTrigger>
                      <SelectContent>
                        {options.seasons.map((season) => (
                          <SelectItem key={season._id} value={season._id}>
                            {season.name} ({season.startDate} – {season.endDate}
                            )
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  {source && (
                    <div className="space-y-3">
                      <div className="flex flex-wrap justify-between gap-2">
                        <p className="text-sm text-muted-foreground">
                          {selection.length} classes selected. Archived classes
                          are optional.
                        </p>
                        <div className="flex gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              setSelected(eligibleClasses.map((row) => row.id))
                            }
                          >
                            Select all
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setSelected([])}
                          >
                            Clear
                          </Button>
                        </div>
                      </div>
                      {!options.classes.length && (
                        <p className="py-4 text-muted-foreground">
                          This season has no classes to copy.
                        </p>
                      )}
                      <ul className="divide-y rounded-md border px-3">
                        {options.classes.map((row) => (
                          <li key={row.id} className="py-3 space-y-1">
                            <label className="flex items-start gap-3">
                              <Checkbox
                                className="mt-1"
                                checked={selection.includes(row.id)}
                                disabled={row.busy || !!row.jobId}
                                onCheckedChange={(checked) =>
                                  setSelected(
                                    checked
                                      ? [...selection, row.id]
                                      : selection.filter((id) => id !== row.id),
                                  )
                                }
                              />
                              <span className="min-w-0">
                                <span className="font-medium">{row.title}</span>
                                <span className="text-muted-foreground text-sm block">
                                  {row.status}
                                  {row.schedule ? ` · ${row.schedule}` : ""}
                                  {row.busy ? " · Copy in progress" : ""}
                                </span>
                              </span>
                            </label>
                            {row.jobId && (
                              <p className="pl-7 text-sm">
                                Already copied or reserved for this destination.{" "}
                                <ExistingCopyLink row={row} />
                              </p>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              )}
              {step === 2 && (
                <>
                  <div className="space-y-2">
                    <Label htmlFor="destination-season">
                      Destination season
                    </Label>
                    <Select value={destination} onValueChange={setDestination}>
                      <SelectTrigger id="destination-season" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="new">Create a new season</SelectItem>
                        {options.seasons
                          .filter((season) => season._id !== source)
                          .map((season) => (
                            <SelectItem key={season._id} value={season._id}>
                              {season.name} ({season.startDate} –{" "}
                              {season.endDate})
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                  </div>
                  {destination === "new" ? (
                    <>
                      <div className="space-y-2">
                        <Label htmlFor="season-name">Season name</Label>
                        <Input
                          id="season-name"
                          value={name}
                          onChange={(event) => setName(event.target.value)}
                          placeholder="e.g. Fall 2027"
                        />
                      </div>
                      <div className="grid gap-4 sm:grid-cols-2">
                        <div className="space-y-2">
                          <Label htmlFor="season-start">Start date</Label>
                          <Input
                            id="season-start"
                            type="date"
                            value={startDate}
                            onChange={(event) =>
                              setStartDate(event.target.value)
                            }
                          />
                        </div>
                        <div className="space-y-2">
                          <Label htmlFor="season-end">End date</Label>
                          <Input
                            id="season-end"
                            type="date"
                            value={endDate}
                            min={startDate}
                            onChange={(event) => setEndDate(event.target.value)}
                          />
                        </div>
                      </div>
                      {startDate && endDate && endDate < startDate && (
                        <ErrorMessage message="The end date must be on or after the start date." />
                      )}
                      <p className="text-sm text-muted-foreground">
                        The season will be created only when you confirm
                        duplication.
                      </p>
                    </>
                  ) : (
                    <p>
                      Classes and copied enrollments will run from{" "}
                      {targetSeason?.startDate} through {targetSeason?.endDate}.
                    </p>
                  )}
                  {reservedClasses.length > 0 && (
                    <div
                      className="space-y-2 rounded-md border p-3 text-sm"
                      role="status"
                    >
                      <p>
                        These classes are already copied or in progress for this
                        season and will be skipped.
                      </p>
                      <ul className="space-y-1">
                        {reservedClasses.map((row) => (
                          <li
                            key={row.id}
                            className="flex flex-wrap justify-between gap-2"
                          >
                            {row.title} <ExistingCopyLink row={row} />
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {selection.length === 0 && (
                    <p role="alert" className="text-sm text-destructive">
                      No selected classes are available. Choose another
                      destination or go back to change the selection.
                    </p>
                  )}
                </>
              )}
              {step === 3 && (
                <>
                  <fieldset disabled={busy} className="min-w-0 space-y-5">
                    <label className="flex items-center gap-3">
                      <Checkbox
                        checked={copyEnrollments}
                        onCheckedChange={(checked) =>
                          setCopyEnrollments(checked === true)
                        }
                      />
                      <span>Copy active student enrollments</span>
                    </label>
                    {copyEnrollments && (
                      <>
                        <div className="space-y-2">
                          <Label htmlFor="roster-date">Copy roster as of</Label>
                          <Input
                            id="roster-date"
                            type="date"
                            min={sourceSeason?.startDate}
                            max={sourceSeason?.endDate}
                            value={effectiveRosterDate}
                            onChange={(event) =>
                              setRosterDate(event.target.value)
                            }
                          />
                          {invalidRosterDate && (
                            <ErrorMessage message="Choose a date within the source season." />
                          )}
                          <p className="text-sm text-muted-foreground">
                            Only currently active students with an Enrolled
                            regular enrollment covering this date will be
                            copied. Historical enrollment statuses are not
                            reconstructed.
                          </p>
                        </div>
                        <div className="space-y-2">
                          <Label htmlFor="copy-tuition">
                            Tuition treatment
                          </Label>
                          <Select value={tuition} onValueChange={setTuition}>
                            <SelectTrigger id="copy-tuition" className="w-full">
                              <SelectValue placeholder="Choose Full month or Prorate" />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="full">Full month</SelectItem>
                              <SelectItem value="prorate">Prorate</SelectItem>
                            </SelectContent>
                          </Select>
                          <p className="text-sm text-muted-foreground">
                            Applies to every copied enrollment. You can adjust
                            individual enrollments afterward.
                          </p>
                        </div>
                      </>
                    )}
                  </fieldset>
                  <p className="text-sm text-muted-foreground">
                    Trials, makeups, per-session signups, attendance, and old
                    lesson changes are not copied.
                  </p>
                </>
              )}
              {step === 4 && review && (
                <>
                  <div className="rounded-md bg-muted p-4 space-y-1">
                    <p className="font-medium">{review.destination.name}</p>
                    <p>
                      {review.destination.startDate} –{" "}
                      {review.destination.endDate}
                    </p>
                    <p className="text-sm">
                      {copyEnrollments
                        ? `Roster as of ${confirmed?.inputs.rosterDate} · ${tuition === "prorate" ? "Prorated" : "Full-month"} tuition`
                        : "Classes only, without enrollments"}
                    </p>
                    <p className="text-sm font-medium pt-2">
                      Classes start as drafts. They stay out of family
                      schedules, tuition, and operational attendance until
                      published.
                    </p>
                  </div>
                  {review.warnings.map((warning) => (
                    <p
                      key={warning}
                      role="status"
                      className="rounded-md border border-amber-500/40 bg-amber-500/5 p-3 text-sm"
                    >
                      {warning}
                    </p>
                  ))}
                  <ul className="divide-y">
                    {review.classes.map((row) => (
                      <li key={row.id} className="py-3 space-y-1">
                        <div className="flex flex-wrap justify-between gap-2">
                          <span className="font-medium">{row.title}</span>
                          <span className="text-sm text-muted-foreground">
                            {row.lessons} lessons · {row.enrollments}{" "}
                            enrollments
                          </span>
                        </div>
                        {row.warnings.map((warning) => (
                          <p
                            key={warning}
                            className="text-sm text-amber-700 dark:text-amber-400"
                          >
                            {warning}
                          </p>
                        ))}
                      </li>
                    ))}
                  </ul>
                  <p className="font-medium">
                    {review.classes.length} classes ·{" "}
                    {review.classes.reduce((sum, row) => sum + row.lessons, 0)}{" "}
                    lessons ·{" "}
                    {review.classes.reduce(
                      (sum, row) => sum + row.enrollments,
                      0,
                    )}{" "}
                    enrollments
                  </p>
                </>
              )}
              <ErrorMessage message={error} />
              <div className="flex justify-between gap-3 pt-2">
                <Button
                  variant="outline"
                  disabled={step === 1 || busy}
                  onClick={() => {
                    setStep(step - 1);
                    setError("");
                    setReview(null);
                  }}
                >
                  Back
                </Button>
                {step < 3 ? (
                  <Button
                    disabled={
                      busy ||
                      !sourceSeason ||
                      !selection.length ||
                      (step === 2 && !destinationValid)
                    }
                    onClick={() => {
                      setStep(step + 1);
                      setError("");
                    }}
                  >
                    Continue
                  </Button>
                ) : step === 3 ? (
                  <Button
                    disabled={
                      busy ||
                      !selection.length ||
                      (copyEnrollments && (!tuition || invalidRosterDate))
                    }
                    onClick={loadReview}
                  >
                    {busy ? "Preparing review…" : "Review duplication"}
                  </Button>
                ) : (
                  <Button
                    disabled={busy || !review}
                    onClick={async () => {
                      if (!review || !confirmed) return;
                      setBusy(true);
                      setError("");
                      try {
                        const id = await start({
                          ...confirmed.inputs,
                          fingerprint: review.fingerprint,
                          token: confirmed.token,
                        });
                        await navigate({
                          to: "/admin/classes/duplicate",
                          search: { job: id },
                          replace: true,
                        });
                      } catch (err) {
                        setError(
                          errorMessage(err, "Could not start duplication."),
                        );
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    {busy ? "Starting copy…" : "Create draft classes"}
                  </Button>
                )}
              </div>
            </>
          )}
        </CardContent>
      </Card>
      {!!options?.jobs.length && (
        <Card>
          <CardHeader>
            <CardTitle>Recent duplications</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-3">
              {options.jobs.map((row) => (
                <li
                  key={row.id}
                  className="flex flex-wrap justify-between gap-2 text-sm"
                >
                  <Link
                    className="underline"
                    to="/admin/classes/duplicate"
                    search={{ job: row.id }}
                  >
                    {options.seasons.find(
                      (season) => season._id === row.destinationSeason,
                    )?.name || "Removed season"}
                  </Link>
                  <span className="text-muted-foreground">
                    {row.completed}/{row.total} classes · {row.status}
                  </span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </>
  );
}
