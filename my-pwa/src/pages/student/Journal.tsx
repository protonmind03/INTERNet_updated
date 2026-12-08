import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Card,
  CardHeader,
  EmptyState,
  ErrorNotice,
  FormError,
  FormField,
  Modal,
  SkeletonRows,
  StatusBadge,
} from "../../components/ui";
import EntryPictures from "../../components/EntryPictures";
import PicturePicker from "../../components/PicturePicker";
import { DailyAccomplishments, ReportParts } from "../../components/WeeklyReport";
import PracticumWeeklyReport from "./PracticumWeeklyReport";
import { API_URL, withStudentAuth } from "../../lib/api";
import { MAX_PICTURES, uploadPictures, type PictureDraft } from "../../lib/attachments";
import { formatDate, formatDateTime } from "../../lib/format";
import { clearDraft, readDraft, saveDraft, savedFetch } from "../../lib/offlineStore";
import { enqueueReport, onReportQueueChange } from "../../lib/offlineReportQueue";
import { recordPushEngagement } from "../../lib/pushDevice";
import QueueStatus from "../../components/QueueStatus";
import { holdTemplate, libraryVersion, releaseTemplate, type LibraryVersion } from "../../lib/formLibrary";
import { useAccount } from "../../lib/session";
import { errorText, toast } from "../../lib/toast";
import { useDraft } from "../../lib/useDraft";
import { useTimeIn } from "./timeInContext";

/*
|--------------------------------------------------------------------------
| WEEKLY REPORT
|--------------------------------------------------------------------------
|
| Called the weekly journal until Round 2; the file, the address (/journal)
| and the routes keep that name.
|
| Once a week the student writes what they did, what they learned, the
| problems they met and what they tried about them. Above the form is what
| they wrote at each time-out that week, to write the report from. The
| supervisor marks the entry reviewed, or returns it with a note; a
| returned entry can be edited and sent again. A reviewed entry is closed.
|
*/

type Journal = {
  id: number;
  week_start: string;
  /** How many pictures are attached. Missing from an older server. */
  pictures?: number;
  activities: string;
  learnings: string;
  challenges: string | null;
  /** Missing on a report written before the field existed. */
  solutions?: string | null;
  status: "Submitted" | "Reviewed" | "Returned";
  review_notes: string | null;
  submitted_at: string;
  reviewed_at: string | null;
};

/** How many earlier weeks can still be written when one was missed. */
const WEEKS_BACK = 4;

/** "YYYY-MM-DD" a number of days from a date key. */
function shiftDate(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

const weekLabel = (week: string) => `${formatDate(week)} to ${formatDate(shiftDate(week, 6))}`;

function standing(journal: Journal): { label: string; tone: "good" | "waiting" | "bad" } {
  if (journal.status === "Reviewed") return { label: "Reviewed", tone: "good" };
  if (journal.status === "Returned") return { label: "Returned to you", tone: "bad" };
  return { label: "Waiting for your supervisor", tone: "waiting" };
}

/**
 * The Weekly part of Progress reports (November 2026): the page around it is
 * pages/student/ProgressReports.tsx. Print gives the whole OJT as the
 * university's Practicum Weekly Report (FM-AA-INT-19).
 */
export default function WeeklyJournal() {
  const student = useAccount("student");
  const studentId = student?.student_id;

  const [journals, setJournals] = useState<Journal[]>([]);
  const [thisWeek, setThisWeek] = useState("");
  const [limits, setLimits] = useState({ min: 30, max: 3000 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  /** The week being written or edited. */
  const [writing, setWriting] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!studentId) return;
    try {
      const response = await savedFetch(
        "student",
        "journals",
        `${API_URL}/api/journals/student/${encodeURIComponent(studentId)}`,
        withStudentAuth()
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || "Could not load your weekly reports.");
      setJournals(data.journals || []);
      setThisWeek(data.current_week_start || "");
      if (data.limits) setLimits(data.limits);
      setError("");
    } catch (loadError) {
      setError(errorText(loadError, "Could not load your weekly reports."));
    } finally {
      setLoading(false);
    }
  }, [studentId]);

  useEffect(() => {
    const refresh = () => {
      void load();
    };
    refresh();
    // A review arrives as a live notification, or a queued report finishes sending.
    window.addEventListener("internet-notification", refresh);
    const stopQueue = onReportQueueChange(refresh);
    return () => {
      window.removeEventListener("internet-notification", refresh);
      stopQueue();
    };
  }, [load]);

  const byWeek = useMemo(() => new Map(journals.map((item) => [item.week_start, item])), [journals]);
  const current = byWeek.get(thisWeek);
  // Recent weeks with nothing written, which can still be filled in.
  const missed = useMemo(
    () =>
      thisWeek
        ? Array.from({ length: WEEKS_BACK }, (_, index) => shiftDate(thisWeek, -7 * (index + 1))).filter(
            (week) => !byWeek.has(week)
          )
        : [],
    [thisWeek, byWeek]
  );
  const earlier = journals.filter((item) => item.week_start !== thisWeek);

  return (
    <>
      <div className="space-y-5 print:hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-white px-4 py-3 ring-1 ring-inset ring-(--role-hairline)">
          <PracticumWeeklyReport journals={journals} />
        </div>
        <QueueStatus />
        {error && <ErrorNotice message={error} onRetry={() => void load()} />}

        <Card>
          <CardHeader
            title="This week"
            description={thisWeek ? weekLabel(thisWeek) : undefined}
            action={
              !loading && thisWeek && !current ? (
                <Button size="sm" icon="edit" onClick={() => setWriting(thisWeek)}>
                  Write
                </Button>
              ) : undefined
            }
          />
          <div className="mt-3">
            {loading ? (
              <SkeletonRows rows={2} />
            ) : current ? (
              <div className="border-t border-slate-100 px-4 py-4 sm:px-5">
                <Entry journal={current} onEdit={() => setWriting(current.week_start)} />
              </div>
            ) : (
              <EmptyState
                icon="note"
                title="Nothing written for this week yet"
                description="You can change it until your supervisor reviews it."
              />
            )}
          </div>
        </Card>

        {!loading && (earlier.length > 0 || missed.length > 0) && (
          <Card>
            <CardHeader icon="list" title="Earlier weeks" />
            <ul className="mt-3 divide-y divide-slate-100 border-t border-slate-100">
              {[...missed.map((week) => ({ week, journal: undefined as Journal | undefined })),
                ...earlier.map((journal) => ({ week: journal.week_start, journal }))]
                .sort((a, b) => (a.week < b.week ? 1 : -1))
                .map(({ week, journal }) => (
                  <li key={week} className="px-4 py-4 sm:px-5">
                    {journal ? (
                      <Entry journal={journal} showWeek onEdit={() => setWriting(week)} />
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <p className="text-sm font-semibold text-slate-900">{weekLabel(week)}</p>
                          <p className="text-sm text-slate-600">No report written.</p>
                        </div>
                        <Button variant="secondary" size="sm" icon="edit" onClick={() => setWriting(week)}>
                          Write
                        </Button>
                      </div>
                    )}
                  </li>
                ))}
            </ul>
          </Card>
        )}
      </div>

      {writing && studentId && (
        <JournalDialog
          key={writing}
          studentId={studentId}
          week={writing}
          journal={byWeek.get(writing) ?? null}
          limits={limits}
          onClose={() => setWriting(null)}
          onSaved={() => {
            setWriting(null);
            void load();
          }}
        />
      )}
    </>
  );
}

function Entry({
  journal,
  showWeek = false,
  onEdit,
}: {
  journal: Journal;
  showWeek?: boolean;
  onEdit: () => void;
}) {
  const state = standing(journal);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        <div>
          {showWeek && (
            <p className="text-sm font-semibold text-slate-900">{weekLabel(journal.week_start)}</p>
          )}
          <p className="text-xs text-slate-500">Sent {formatDateTime(journal.submitted_at)}</p>
        </div>
        <StatusBadge status={state.label} tone={state.tone} />
      </div>

      {journal.review_notes && (
        <p
          data-focus="supervisor-note"
          className={`rounded-lg px-3 py-2.5 text-sm ${
            journal.status === "Returned"
              ? "bg-amber-50 text-amber-950 ring-1 ring-inset ring-amber-600/20"
              : "bg-slate-100 text-slate-700"
          }`}
        >
          <span className="font-semibold">
            {journal.status === "Submitted" ? "Your supervisor asked earlier:" : "Your supervisor:"}
          </span>{" "}
          {journal.review_notes}
        </p>
      )}

      <ReportParts report={journal} />
      <EntryPictures role="student" owner="journal" ownerId={journal.id} count={journal.pictures} />

      {journal.status !== "Reviewed" && (
        <Button variant="secondary" size="sm" icon="edit" onClick={onEdit}>
          {journal.status === "Returned" ? "Edit and send again" : "Edit"}
        </Button>
      )}
    </div>
  );
}

function JournalDialog({
  studentId,
  week,
  journal,
  limits,
  onClose,
  onSaved,
}: {
  studentId: string;
  week: string;
  journal: Journal | null;
  limits: { min: number; max: number };
  onClose: () => void;
  onSaved: () => void;
}) {
  const [activities, setActivities] = useState(journal?.activities || "");
  const [learnings, setLearnings] = useState(journal?.learnings || "");
  const [challenges, setChallenges] = useState(journal?.challenges || "");
  const [solutions, setSolutions] = useState(journal?.solutions || "");
  // The week's logs are already loaded for the page: what was written at
  // each time-out is shown above the form.
  const { attendance } = useTimeIn();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  // Pictures chosen here are sent once the report itself is saved. How many
  // more fit depends on how many the report already has.
  const [pictures, setPictures] = useState<PictureDraft[]>([]);
  const [pictureProgress, setPictureProgress] = useState<Record<string, number>>({});
  const [already, setAlready] = useState(0);

  // A new entry is kept as it is typed; an edit starts from what was sent.
  const draft = journal ? null : week;
  const clearActivities = useDraft("student", draft && `journal-did:${draft}`, activities, setActivities);
  const clearLearnings = useDraft("student", draft && `journal-learned:${draft}`, learnings, setLearnings);
  const clearChallenges = useDraft("student", draft && `journal-hard:${draft}`, challenges, setChallenges);
  const clearSolutions = useDraft("student", draft && `journal-solved:${draft}`, solutions, setSolutions);

  // Plan A, Task 7: the Weekly Report (FM-AA-INT-19) version a new entry is started on is
  // kept with its draft, so an entry written offline and sent after a newer version is in
  // force is still that version's (the server checks it). Kept once something is typed.
  const versionDraft = draft && `journal-version:${draft}`;
  const [startedOn, setStartedOn] = useState<{ id: number; version?: LibraryVersion } | null>(null);
  // Whether the version is already kept with the draft (read back, or saved once typed).
  const versionKept = useRef(false);
  useEffect(() => {
    if (!versionDraft) return;
    let live = true;
    versionKept.current = false;
    void readDraft("student", versionDraft).then(async (kept) => {
      if (!live) return;
      if (/^\d+$/.test(kept)) {
        versionKept.current = true;
        return setStartedOn({ id: Number(kept) });
      }
      const version = await libraryVersion("FM-AA-INT-19");
      if (live && version) setStartedOn({ id: version.id, version });
    });
    return () => {
      live = false;
    };
  }, [versionDraft]);
  const typed = Boolean(activities.trim() || learnings.trim());
  useEffect(() => {
    if (!versionDraft || !typed || !startedOn || versionKept.current) return;
    versionKept.current = true;
    void saveDraft("student", versionDraft, String(startedOn.id));
    // Its file stays on this phone while the entry is being written.
    if (startedOn.version) holdTemplate(`journal:${draft}`, startedOn.version);
  }, [versionDraft, typed, startedOn, draft]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (activities.trim().length < limits.min) {
      return setError(`Say a little more about what you did (at least ${limits.min} characters).`);
    }
    if (learnings.trim().length < limits.min) {
      return setError(`Say a little more about what you learned (at least ${limits.min} characters).`);
    }
    setSaving(true);
    setError("");
    try {
      const send = async (version: number | null) => {
        const response = await fetch(
          `${API_URL}/api/journals/student/${encodeURIComponent(studentId)}/${week}`,
          withStudentAuth({
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ activities, learnings, challenges, solutions, ...(version ? { template_version_id: version } : {}) }),
          })
        );
        return { response, data: await response.json().catch(() => ({})) };
      };
      let { response, data } = await send(draft && startedOn ? startedOn.id : null);
      if (response.status === 400 && data.code === "BAD_TEMPLATE_VERSION" && versionDraft) {
        // The version kept with the draft is no longer one the server takes (too old, or
        // the database was reset): forgotten, and the entry is sent on the version in force.
        await clearDraft("student", versionDraft);
        releaseTemplate(`journal:${draft}`);
        versionKept.current = true;
        setStartedOn(null);
        ({ response, data } = await send(null));
      }
      if (!response.ok) throw new Error(data.message || "The weekly report could not be saved.");
      clearActivities();
      clearLearnings();
      clearChallenges();
      clearSolutions();
      if (versionDraft) {
        void clearDraft("student", versionDraft);
        releaseTemplate(`journal:${draft}`);
      }
      const savedId = Number(data.journal?.id ?? journal?.id);
      if (pictures.length > 0 && Number.isInteger(savedId) && savedId > 0) {
        const { sent, failure } = await uploadPictures("student", "journal", savedId, pictures, (key, percent) =>
          setPictureProgress((current) => ({ ...current, [key]: percent }))
        );
        for (const draft of pictures) URL.revokeObjectURL(draft.preview);
        if (failure) {
          // The report is saved; say so, and what happened to the pictures.
          toast.error(`Weekly report saved. ${sent} of ${pictures.length} pictures were attached: ${failure}`);
          recordPushEngagement();
      onSaved();
          return;
        }
      }
      toast.success(
        journal?.status === "Returned"
          ? "Weekly report sent to your supervisor again."
          : journal
            ? "Weekly report updated."
            : "Weekly report sent to your supervisor."
      );
      recordPushEngagement();
      onSaved();
    } catch (saveError) {
      // Plan E Task 2: if offline or network dropped, queue the weekly report instead of failing.
      if (!navigator.onLine || saveError instanceof TypeError) {
        try {
          await enqueueReport("weekly_report", {
            weekStart: week,
            activities,
            learnings,
            challenges,
          });
          clearActivities();
          clearLearnings();
          clearChallenges();
          clearSolutions();
          toast.info("You're offline. Your weekly report is waiting to send automatically once you reconnect.");
          recordPushEngagement();
      onSaved();
          return;
        } catch {
          /* fall through to normal error message */
        }
      }
      setError(errorText(saveError, "The weekly report could not be saved."));
    } finally {
      setSaving(false);
    }
  };

  const field = (
    id: string,
    label: string,
    hint: string,
    value: string,
    onChange: (text: string) => void,
    required: boolean
  ) => (
    <FormField label={label} htmlFor={id} hint={hint}>
      <textarea
        id={id}
        rows={4}
        required={required}
        maxLength={limits.max}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="field resize-none"
      />
    </FormField>
  );

  return (
    <Modal
      open
      onClose={() => !saving && onClose()}
      title={journal ? "Edit weekly report" : "Write weekly report"}
      description={`Week of ${weekLabel(week)}`}
      locked={saving}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" form="journal-form" busy={saving} failed={Boolean(error)}>
            {saving ? "Sending" : journal?.status === "Returned" ? "Send again" : journal ? "Save changes" : "Send to supervisor"}
          </Button>
        </>
      }
    >
      <form id="journal-form" onSubmit={submit} className="space-y-4">
        <DailyAccomplishments weekStart={week} logs={attendance.logs} />
        {journal?.status === "Returned" && journal.review_notes && (
          <p className="rounded-lg bg-amber-50 px-3 py-2.5 text-sm text-amber-950 ring-1 ring-inset ring-amber-600/20">
            <span className="font-semibold">Your supervisor:</span> {journal.review_notes}
          </p>
        )}
        {field(
          "journal-activities",
          "What I did",
          "The tasks you worked on and what you finished.",
          activities,
          setActivities,
          true
        )}
        {field(
          "journal-learnings",
          "What I learned",
          "A skill, a tool, or how the company does something.",
          learnings,
          setLearnings,
          true
        )}
        {field(
          "journal-challenges",
          "Problems encountered (optional)",
          "Anything that slowed you down or that you could not do.",
          challenges,
          setChallenges,
          false
        )}
        {field(
          "journal-solutions",
          "Solutions tried or identified (optional)",
          "What you did about those problems, or what you now think would work.",
          solutions,
          setSolutions,
          false
        )}
        {journal && (
          <EntryPictures
            role="student"
            owner="journal"
            ownerId={journal.id}
            onCount={(count) => setAlready(count)}
            className=""
          />
        )}
        <PicturePicker
          drafts={pictures}
          onChange={setPictures}
          max={MAX_PICTURES - already}
          disabled={saving}
          progress={pictureProgress}
        />
        <FormError message={error} />
      </form>
    </Modal>
  );
}
