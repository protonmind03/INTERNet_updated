import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { API_URL, withSupervisorAuth } from "../../lib/api";
import { useLiveRefresh } from "../../lib/liveRefresh";
import { notifyDataChanged } from "../../lib/navCounts";
import { savedFetch } from "../../lib/offlineStore";
import { errorText, withWorkingToast } from "../../lib/toast";
import type { OfflineAttestation } from "../../components/AttestedNote";
import type { NoPhotoReason } from "../../lib/offlineQueue";

/*
|--------------------------------------------------------------------------
| SUPERVISOR DATA
|--------------------------------------------------------------------------
|
| Everything a supervisor works with comes from six lists: their interns,
| and those interns' attendance logs, tasks, documents, absences and weekly
| journals. This
| hook loads them once and exposes the review actions, so the Review queue
| and the individual pages always show the same thing.
|
*/

export type Intern = {
  student_id: string;
  name: string;
  email: string;
  program: string | null;
  company: string | null;
  required_hours: number;
  hours_rendered: number;
  active_tasks: number;
  tasks_awaiting_review: number;
  completion: number;
  /** Entered by the intern on their own profile. */
  phone?: string | null;
  emergency_contact_name?: string | null;
  emergency_contact_phone?: string | null;
  /** Where the coordinator placed them: "BSIT" and "BSIT 4A". */
  program_code?: string | null;
  block_name?: string | null;
  /** PSU redesign (migration 071): the major, and the program's or major's organisation mark and name. */
  major?: string | null;
  org_mark_key?: string | null;
  org_name?: string | null;
  /** Plan B Task 10: the open deployment's status, and its department (null while "Unassigned" or with no deployment). */
  deployment_status?: string | null;
  department?: string | null;
};

import type { StepVerifications } from "../../components/StepMarks";

export type AttendanceEntry = {
  /** Phase 2.1: where the time-in was made, as a distance from the company only. */
  geo_status?: "inside" | "outside" | "denied" | "unavailable" | "no_fence" | null;
  geo_distance_m?: number | null;
  geo_source?: "server" | "phone" | null;
  geo_needs_review?: boolean;
  /** Iteration 22: how each later step was made. */
  step_verifications?: StepVerifications | null;
  id: number;
  student_id: string;
  student_name: string;
  program: string | null;
  date: string;
  time_in: string | null;
  break_time: string | null;
  break_end_time: string | null;
  time_out: string | null;
  hours: number | string | null;
  note: string | null;
  status: "Pending" | "Verified" | "Rejected" | "Flagged";
  /** A clean pending day: the day ("YYYY-MM-DD") after which it counts on its own; null otherwise (2026-10-27). */
  auto_count_on?: string | null;
  /** Counted by the system after its two working days, not by a person. */
  auto_counted?: boolean;
  verifier_role?: string | null;
  /** Moves on every change (migration 062); sent back with a decision. Missing from an older server. */
  version?: number;
  image_url: string | null;
  review_notes: string | null;
  verified_at: string | null;
  /** What the intern wrote when correcting or resubmitting this log. */
  correction_note: string | null;
  corrected_at: string | null;
  /**
   * How the photo was taken: by the intern's camera check, or by the
   * supervisor in person. Empty for older logs and for a photo the intern
   * replaced afterwards, neither of which was camera-checked.
   */
  capture_method: "liveness" | "supervisor" | null;
  /** At least one step's time came from the intern's phone while it was offline. */
  recorded_offline?: boolean;
  /** The time-in itself was recorded with no connection: no photo and no camera check. */
  offline_time_in?: boolean;
  /** Phase 2.7: why there is no photo (no connection, the camera check could not run, or it took too long). */
  no_photo_reason?: NoPhotoReason | null;
  /**
   * How far the intern's phone clock was from the server's when offline steps
   * of this log were sent, in seconds; positive when the phone was ahead.
   * Null when it was not measured.
   */
  clock_skew_seconds?: number | null;
  /** 'time_in' when the photo was rejected, 'attendance' when the whole day was. */
  rejection_scope?: "time_in" | "attendance" | null;
  photo_rejection_reason?: string | null;
  /** After a photo rejection: waiting for a new one, taken, or not taken in time. */
  photo_redo_status?: "required" | "submitted" | "missed" | null;
  photo_redo_due_at?: string | null;
  /** The photo that was rejected, kept when a new one replaced it. */
  rejected_photo_path?: string | null;
  /** Set on a time-in recorded offline with the camera check and a record the phone signed. */
  offline_attestation?: OfflineAttestation | null;
  /** What the intern wrote at time-out about the day's work. */
  accomplishments?: string | null;
  /** How many pictures are attached. Missing from an older server. */
  pictures?: number;
  /** The tasks the intern said they worked on that day. */
  tasks?: { id: number; title: string }[];
  /** Minutes after the shift's start the time-in was made; 0 on time, null with no schedule (Iteration 18). */
  late_minutes?: number | null;
  /** Set when the supervisor corrected the times on this log, with the reason. */
  time_corrected_at?: string | null;
  time_correction_reason?: string | null;
  /** level: "standard" (head turns) or "strict" (with the light test); absent before the levels. */
  liveness_checks: { level?: "standard" | "strict"; flash?: string; attempts?: number | null } | null;
  /** Why the supervisor recorded the time-in instead of the camera check. */
  capture_reason: string | null;
};

/** The lists a supervisor page can ask for. */
export type WorkList = "interns" | "attendance" | "tasks" | "documents" | "absences" | "journals" | "overtime";

const ALL_LISTS: readonly WorkList[] = [
  "interns",
  "attendance",
  "tasks",
  "documents",
  "absences",
  "journals",
  "overtime",
];

export type TaskStatus = "Pending" | "In Progress" | "Submitted" | "Reviewed";

export type TaskEntry = {
  id: number;
  student_id: string;
  student_name: string;
  title: string;
  description: string | null;
  priority: "High" | "Medium" | "Low" | null;
  status: TaskStatus;
  /** Moves on every change (migration 062); sent back with a decision. Missing from an older server. */
  version?: number;
  due_date: string | null;
  created_at: string;
  submission_notes: string | null;
  submission_file: string | null;
  submitted_at: string | null;
  review_notes: string | null;
  review_rating: number | null;
  reviewed_at: string | null;
  /** A file the supervisor attached when assigning the task. */
  attachment_file: string | null;
  attachment_name: string | null;
  /** True while the intern cannot see the task yet: its release day has not come. */
  scheduled?: boolean;
  /** "YYYY-MM-DD", when the task was given a day to be released on. */
  release_day?: string | null;
  /** Shared by the rows of one team task (one row per member). */
  group_task_id?: number | null;
  /** The team it was given to, while that team exists. */
  team_name?: string | null;
};

export type DocumentEntry = {
  id: number;
  student_id: string;
  student_name: string;
  doc_type: string;
  original_filename: string;
  mime_type: string | null;
  size_bytes: number | string;
  status: "Pending" | "Approved" | "Rejected";
  /** Moves on every change (migration 062); sent back with a decision. Missing from an older server. */
  version?: number;
  review_notes: string | null;
  uploaded_at: string;
  reviewed_at: string | null;
};

export type AbsenceEntry = {
  id: number;
  student_id: string;
  student_name: string;
  date: string;
  reason: string;
  status: "Pending" | "Excused" | "Unexcused";
  /** Moves on every change (migration 062); sent back with a decision. Missing from an older server. */
  version?: number;
  review_notes: string | null;
  created_at: string;
};

/** One week's journal, written by the intern. */
export type JournalEntry = {
  id: number;
  student_id: string;
  student_name: string;
  /** The Monday the week starts on. */
  week_start: string;
  /** How many pictures are attached. Missing from an older server. */
  pictures?: number;
  activities: string;
  learnings: string;
  challenges: string | null;
  /** Missing on a report written before the field existed. */
  solutions?: string | null;
  status: "Submitted" | "Reviewed" | "Returned";
  /** Moves on every change (migration 062); sent back with a decision. Missing from an older server. */
  version?: number;
  /** What the supervisor wrote; on a resubmitted journal, what they asked for. */
  review_notes: string | null;
  submitted_at: string;
  reviewed_at: string | null;
};

/** Phase 1.4: an intern's request to work past the scheduled end. */
export type OvertimeEntry = {
  id: number;
  student_id: string;
  student_name: string;
  work_date: string;
  planned_start: string;
  planned_end: string;
  reason: string;
  form_name: string | null;
  status: "pending" | "approved" | "rejected" | "cancelled";
  decision_note: string | null;
  version: number;
  created_at: string;
  /** Approved requests in that ISO week, for the limit. */
  approved_that_week: number;
};

/** One thing waiting for the supervisor's decision. */
export type QueueItem =
  | { kind: "attendance"; key: string; waitingSince: string; entry: AttendanceEntry }
  | { kind: "task"; key: string; waitingSince: string; entry: TaskEntry }
  | { kind: "document"; key: string; waitingSince: string; entry: DocumentEntry }
  | { kind: "absence"; key: string; waitingSince: string; entry: AbsenceEntry }
  | { kind: "journal"; key: string; waitingSince: string; entry: JournalEntry }
  | { kind: "overtime"; key: string; waitingSince: string; entry: OvertimeEntry };

/** `saveAs` names the copy kept for offline reading; without it nothing is kept. */
async function getJson(path: string, saveAs?: string): Promise<Record<string, unknown>> {
  const response = saveAs
    ? await savedFetch("supervisor", saveAs, `${API_URL}${path}`, withSupervisorAuth())
    : await fetch(`${API_URL}${path}`, withSupervisorAuth());
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(typeof data.message === "string" ? data.message : "Could not load data.");
  }
  return data;
}

async function sendJson(
  method: "PATCH" | "POST",
  path: string,
  body: unknown,
  fallback: string
): Promise<void> {
  const response = await fetch(
    `${API_URL}${path}`,
    withSupervisorAuth({
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    })
  );
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(typeof data.message === "string" ? data.message : fallback);
  }
}

/**
 * `lists` names what the page actually shows. The Review queue needs all
 * six; a page such as Evaluations only needs the interns, and asking for
 * just that keeps it from downloading every log, task and document first.
 */
export function useSupervisorWork(
  supervisorId: string | undefined,
  lists: readonly WorkList[] = ALL_LISTS
) {
  // The same lists in a fixed order, so the page can pass a new array each render.
  const wanted = ALL_LISTS.filter((list) => lists.includes(list)).join(",");
  const [interns, setInterns] = useState<Intern[]>([]);
  const [attendance, setAttendance] = useState<AttendanceEntry[]>([]);
  const [tasks, setTasks] = useState<TaskEntry[]>([]);
  const [documents, setDocuments] = useState<DocumentEntry[]>([]);
  const [absences, setAbsences] = useState<AbsenceEntry[]>([]);
  const [journals, setJournals] = useState<JournalEntry[]>([]);
  const [overtime, setOvertime] = useState<OvertimeEntry[]>([]);
  const [overtimeLimit, setOvertimeLimit] = useState(2);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // A burst of live notifications should not start a burst of reloads: while
  // one is running, later requests share it and at most one more follows.
  const inFlight = useRef<Promise<void> | null>(null);
  const queued = useRef(false);

  const fetchAll = useCallback(async () => {
    if (!supervisorId) return;
    const id = encodeURIComponent(supervisorId);
    const want = (list: WorkList) => wanted.split(",").includes(list);
    const get = (list: WorkList, path: string) =>
      want(list) ? getJson(path) : Promise.resolve(null);
    try {
      // The intern list is the one part kept for offline reading. It is
      // settled by itself, so with no connection the interns still show
      // from their saved copy while the other lists report the problem.
      const internRequest = want("interns")
        ? getJson(`/api/supervisor/${id}/interns`, "interns")
        : Promise.resolve(null);
      internRequest
        .then((data) => {
          if (data) setInterns((data.interns as Intern[]) || []);
        })
        .catch(() => {});
      const [internData, attendanceData, taskData, documentData, absenceData, journalData, overtimeData] =
        await Promise.all([
          internRequest,
          get("attendance", `/api/supervisor/attendance/${id}`),
          get("tasks", `/api/tasks/supervisor/${id}`),
          get("documents", `/api/documents/supervisor`),
          get("absences", `/api/absences/supervisor`),
          // The newest list: if it cannot be loaded, the rest of the queue still shows.
          get("journals", `/api/journals/supervisor`).catch(() => null),
          // Phase 1.4: likewise for overtime.
          get("overtime", `/api/supervisor/overtime`).catch(() => null),
        ]);
      if (internData) setInterns((internData.interns as Intern[]) || []);
      if (attendanceData) setAttendance((attendanceData.attendance as AttendanceEntry[]) || []);
      if (taskData) setTasks((taskData.tasks as TaskEntry[]) || []);
      if (documentData) setDocuments((documentData.documents as DocumentEntry[]) || []);
      if (absenceData) setAbsences((absenceData.absences as AbsenceEntry[]) || []);
      if (journalData) setJournals((journalData.journals as JournalEntry[]) || []);
      if (overtimeData) {
        setOvertime((overtimeData.requests as OvertimeEntry[]) || []);
        if (typeof overtimeData.limit === "number") setOvertimeLimit(overtimeData.limit);
      }
      setError("");
    } catch (loadError) {
      setError(errorText(loadError, "Could not load your interns' records."));
    } finally {
      setLoading(false);
    }
  }, [supervisorId, wanted]);

  const load = useCallback((): Promise<void> => {
    if (inFlight.current) {
      queued.current = true;
      return inFlight.current;
    }
    const run = (async () => {
      do {
        queued.current = false;
        await fetchAll();
      } while (queued.current);
    })().finally(() => {
      inFlight.current = null;
    });
    inFlight.current = run;
    return run;
  }, [fetchAll]);

  useEffect(() => {
    void load();
  }, [load]);
  // Kept current without a reload (sv10-26). An intern timing in or handing in work raises a live
  // notification; a decision made in another tab, coming back to the tab, and a quiet check every
  // 30 s while it is in view cover the times the live stream is down (lib/liveRefresh.ts).
  useLiveRefresh(() => {
    void load();
  });

  const queue = useMemo<QueueItem[]>(() => {
    const items: QueueItem[] = [
      ...attendance
        // A time-in the supervisor recorded in person is already approved by
        // them; it is verified by itself when the intern times out.
        .filter(
          (entry) =>
            entry.status === "Pending" &&
            !(entry.capture_method === "supervisor" && !entry.time_out) &&
            // A clean day counts on its own: it is not waiting for a decision (2026-10-27).
            !entry.auto_count_on
        )
        .map((entry) => ({
          kind: "attendance" as const,
          key: `attendance-${entry.id}`,
          waitingSince: entry.time_out || entry.time_in || entry.date,
          entry,
        })),
      ...tasks
        .filter((entry) => entry.status === "Submitted")
        .map((entry) => ({
          kind: "task" as const,
          key: `task-${entry.id}`,
          waitingSince: entry.submitted_at || entry.created_at,
          entry,
        })),
      ...documents
        .filter((entry) => entry.status === "Pending")
        .map((entry) => ({
          kind: "document" as const,
          key: `document-${entry.id}`,
          waitingSince: entry.uploaded_at,
          entry,
        })),
      ...absences
        .filter((entry) => entry.status === "Pending")
        .map((entry) => ({
          kind: "absence" as const,
          key: `absence-${entry.id}`,
          waitingSince: entry.created_at,
          entry,
        })),
      ...journals
        .filter((entry) => entry.status === "Submitted")
        .map((entry) => ({
          kind: "journal" as const,
          key: `journal-${entry.id}`,
          waitingSince: entry.submitted_at,
          entry,
        })),
      ...overtime
        .filter((entry) => entry.status === "pending")
        .map((entry) => ({
          kind: "overtime" as const,
          key: `overtime-${entry.id}`,
          waitingSince: entry.created_at,
          entry,
        })),
    ];
    // Longest wait first.
    return items.sort(
      (a, b) => new Date(a.waitingSince).getTime() - new Date(b.waitingSince).getTime()
    );
  }, [attendance, tasks, documents, absences, journals, overtime]);

  /*
  | Iteration 12: each decision sends the version of the record as this
  | screen last loaded it (expected_version). If someone else changed it in
  | between, the server refuses with 409 and says how it is now; the message
  | is shown and the reload below brings the screen up to date.
  */
  const seen = useRef({ attendance, tasks, documents, absences, journals });
  useEffect(() => {
    seen.current = { attendance, tasks, documents, absences, journals };
  }, [attendance, tasks, documents, absences, journals]);
  const versionOf = useCallback(
    (list: "attendance" | "tasks" | "documents" | "absences" | "journals", id: number): number | undefined =>
      (seen.current[list] as { id: number; version?: number }[]).find((item) => item.id === id)?.version,
    []
  );

  /**
   * Runs one change, then reloads. The reload also happens when the change
   * is refused, because a refusal usually means the item was changed by
   * someone else and the screen is out of date.
   */
  const change = useCallback(
    async (work: () => Promise<void>) => {
      try {
        await work();
      } catch (changeError) {
        await load();
        throw changeError;
      }
      await load();
      notifyDataChanged();
    },
    [load]
  );

  const decideAttendance = useCallback(
    // "Pending" withdraws an earlier decision and returns the log to the queue.
    // `expected` is the status the supervisor was looking at; the decision is
    // refused if the coordinator changed the log in the meantime.
    (
      id: number,
      status: "Verified" | "Rejected" | "Pending",
      reason?: string,
      expected?: AttendanceEntry["status"],
      // Said when verifying a time-in that has no photo: the server asks for it.
      confirmOfflineTimeIn?: boolean
    ) =>
      change(() =>
        sendJson(
          "PATCH",
          `/api/attendance/${id}/status`,
          {
            status,
            reason: reason?.trim() || undefined,
            expected_status: expected,
            expected_version: versionOf("attendance", id),
            confirm_offline_time_in: confirmOfflineTimeIn || undefined,
          },
          "The attendance log could not be updated."
        )
      ),
    [change, versionOf]
  );

  /**
   * Rejects only the photo of today's open log: the intern keeps working and
   * is asked to retake it (backend services/photoRedo.ts).
   */
  const rejectTimeIn = useCallback(
    (id: number, reason: string) =>
      change(() =>
        sendJson(
          "POST",
          `/api/attendance/${id}/reject-time-in`,
          { reason: reason.trim(), expected_version: versionOf("attendance", id) },
          "The time-in photo could not be rejected."
        )
      ),
    [change, versionOf]
  );

  /** Takes back a photo rejection made in the last 15 minutes, while no new photo has been taken. */
  const undoRejectTimeIn = useCallback(
    (id: number) =>
      change(() =>
        sendJson("POST", `/api/attendance/${id}/reject-time-in/undo`, {}, "The rejection could not be taken back.")
      ),
    [change]
  );

  /** Sets the times on a log ("HH:MM", or null for no break / still open), with a reason. */
  const correctTimes = useCallback(
    (
      id: number,
      times: {
        time_in: string;
        break_time: string | null;
        break_end_time: string | null;
        time_out: string | null;
      },
      reason: string
    ) =>
      change(() =>
        sendJson(
          "PATCH",
          `/api/attendance/${id}/times`,
          { ...times, reason: reason.trim() },
          "The times could not be corrected."
        )
      ),
    [change]
  );

  /**
   * Records an intern's time-in with a photo the supervisor took, for when
   * the camera check cannot run on the intern's device.
   */
  const recordTimeIn = useCallback(
    (studentId: string, photo: File, reason: string, note: string) =>
      change(async () => {
        const form = new FormData();
        form.append("student_id", studentId);
        form.append("reason", reason.trim());
        if (note.trim()) form.append("note", note.trim());
        // Already made smaller by the page that chose it (RecordTimeIn).
        form.append("image", photo);
        const response = await fetch(
          `${API_URL}/api/supervisor/attendance/record`,
          withSupervisorAuth({ method: "POST", body: form })
        );
        const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        if (!response.ok) {
          throw new Error(
            typeof data.message === "string" ? data.message : "The time-in could not be recorded."
          );
        }
      }),
    [change]
  );

  /** Verifies several complete logs, reloading once at the end. */
  const verifyMany = useCallback(
    async (ids: number[]): Promise<{ done: number; failure: string }> => {
      let done = 0;
      let failure = "";
      for (const id of ids) {
        try {
          await sendJson(
            "PATCH",
            `/api/attendance/${id}/status`,
            { status: "Verified", expected_status: "Pending", expected_version: versionOf("attendance", id) },
            "A log could not be saved."
          );
          done += 1;
        } catch (verifyError) {
          failure = errorText(verifyError, "A log could not be saved.");
          break;
        }
      }
      await load();
      notifyDataChanged();
      return { done, failure };
    },
    [load, versionOf]
  );

  /**
   * Approves several waiting documents, or excuses several waiting
   * absences, one after another. Stops at the first one that is refused
   * and says how far it got; reloads once at the end.
   */
  const decideMany = useCallback(
    async (
      kind: "document" | "absence",
      ids: number[]
    ): Promise<{ done: number; failure: string }> => {
      let done = 0;
      let failure = "";
      for (const id of ids) {
        try {
          await (kind === "document"
            ? sendJson(
                "PATCH",
                `/api/documents/${id}/review`,
                { status: "Approved", review_notes: "", expected_version: versionOf("documents", id) },
                "A document could not be saved."
              )
            : sendJson(
                "PATCH",
                `/api/absences/${id}/review`,
                { status: "Excused", notes: "", expected_version: versionOf("absences", id) },
                "An absence could not be saved."
              ));
          done += 1;
        } catch (decideError) {
          failure = errorText(decideError, "One could not be saved.");
          break;
        }
      }
      await load();
      notifyDataChanged();
      return { done, failure };
    },
    [load, versionOf]
  );

  const decideTask = useCallback(
    (id: number, status: "Reviewed" | "In Progress", notes: string, rating: number | null) =>
      change(() =>
        sendJson(
          "PATCH",
          `/api/tasks/${id}/review`,
          { status, review_notes: notes.trim(), review_rating: rating || null, expected_version: versionOf("tasks", id) },
          "The task review could not be saved."
        )
      ),
    [change, versionOf]
  );

  const undoTask = useCallback(
    (id: number) =>
      change(() =>
        sendJson("POST", `/api/tasks/${id}/review/undo`, null, "The review could not be undone.")
      ),
    [change]
  );

  const decideDocument = useCallback(
    (id: number, status: "Approved" | "Rejected", notes: string) =>
      change(() =>
        sendJson(
          "PATCH",
          `/api/documents/${id}/review`,
          { status, review_notes: notes.trim(), expected_version: versionOf("documents", id) },
          "The document review could not be saved."
        )
      ),
    [change, versionOf]
  );

  const undoDocument = useCallback(
    (id: number) =>
      change(() =>
        sendJson(
          "POST",
          `/api/documents/${id}/review/undo`,
          null,
          "The review could not be undone."
        )
      ),
    [change]
  );

  const decideAbsence = useCallback(
    // "Pending" withdraws the decision.
    (id: number, status: "Excused" | "Unexcused" | "Pending", notes: string) =>
      change(() =>
        sendJson(
          "PATCH",
          `/api/absences/${id}/review`,
          { status, notes: notes.trim(), expected_version: versionOf("absences", id) },
          "The absence could not be reviewed."
        )
      ),
    [change, versionOf]
  );

  // Phase 1.4: approve (within the week's limit) or reject with a note, from the version loaded.
  const decideOvertime = useCallback(
    (entry: OvertimeEntry, decision: "approve" | "reject", note: string) =>
      change(async () => {
        const response = await fetch(
          `${API_URL}/api/supervisor/overtime/${entry.id}/decision`,
          withSupervisorAuth({
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ decision, note: note.trim(), expected_version: entry.version }),
          })
        );
        const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        if (!response.ok) throw new Error(typeof data.message === "string" ? data.message : "The overtime could not be decided.");
      }),
    [change]
  );

  const decideJournal = useCallback(
    // "Submitted" withdraws the decision.
    (id: number, status: "Reviewed" | "Returned" | "Submitted", notes: string) =>
      change(() =>
        sendJson(
          "PATCH",
          `/api/journals/${id}/review`,
          { status, notes: notes.trim(), expected_version: versionOf("journals", id) },
          "The weekly report could not be reviewed."
        )
      ),
    [change, versionOf]
  );

  return {
    interns,
    attendance,
    tasks,
    documents,
    absences,
    journals,
    overtime,
    overtimeLimit,
    queue,
    loading,
    error,
    reload: load,
    decideAttendance,
    rejectTimeIn,
    undoRejectTimeIn,
    correctTimes,
    recordTimeIn,
    verifyMany,
    decideMany,
    decideTask,
    undoTask,
    decideDocument,
    undoDocument,
    decideAbsence,
    decideJournal,
    decideOvertime,
  };
}

export type SupervisorWork = ReturnType<typeof useSupervisorWork>;

/** Downloads a submitted document through the supervisor's session. */
export async function downloadDocument(entry: DocumentEntry): Promise<void> {
  const response = await withWorkingToast("Preparing the file…", () =>
    fetch(`${API_URL}/api/documents/${entry.id}/file`, withSupervisorAuth())
  );
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.message || "The document could not be downloaded.");
  }
  const objectUrl = URL.createObjectURL(await response.blob());
  const link = window.document.createElement("a");
  link.href = objectUrl;
  link.download = entry.original_filename;
  window.document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}
