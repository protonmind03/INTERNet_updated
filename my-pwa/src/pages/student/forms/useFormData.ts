import { useCallback, useEffect, useState } from "react";
import { API_URL, withStudentAuth } from "../../../lib/api";
import { readRecord, saveRecord, savedFetch } from "../../../lib/offlineStore";
import { useAccount } from "../../../lib/session";
import type { TimeRecordHeaderData } from "../../../lib/timeRecordHeader";
import { logDateKey, type AttendanceLog } from "../useAttendance";
import { EMPTY, LOCK_SOURCE, type Fields, type LockSource } from "./formModel";
import { weekRange, type TimeframeData, type WeeklyData } from "./recordForms";

/*
|--------------------------------------------------------------------------
| UNIFIED STUDENT FORM PREFILL (Profile Life Data + Public System Records)
|--------------------------------------------------------------------------
|
| Fetches GET /api/students/:studentId/form-prefill so every form shares one
| canonical source of truth:
|   - "profile" fields are always locked on forms (edited in Account Settings).
|   - "system" fields (academics, agency, supervisor, instructor, deployment)
|     are locked whenever the system provides a value.
|   - "editable" fields (cedula, signed place, release date) stay editable and
|     are persisted locally on this device.
|
*/

export type MissingProfileField = { key: string; label: string };

export type PrefillContacts = {
  coordinatorName?: string;
  directorName?: string;
  instructorName?: string;
  supervisorName?: string;
};

type FormPrefillResponse = {
  profile: {
    first_name: string;
    middle_name: string;
    last_name: string;
    suffix: string;
    full_name: string;
    date_of_birth: string;
    age: string;
    sex: string;
    civil_status: string;
    phone: string;
    email: string;
    current_address: string;
    home_address: string;
    guardian_name: string;
  };
  academics: {
    campus_name: string;
    course: string;
    major: string;
    year_section: string;
    required_hours: number | null;
    term_start: string;
    term_end: string;
  };
  placement: {
    company_name: string;
    company_address: string;
    company_head: string;
    company_contact: string;
    department_name: string;
    start_date: string;
    end_date: string;
    job_description: string;
  };
  contacts: {
    supervisor: { name: string } | null;
    instructor: { name: string } | null;
    coordinator: { name: string } | null;
    director: { name: string } | null;
  };
  missing_profile_fields: MissingProfileField[];
};

const capitalize = (val: string) => (val ? val[0].toUpperCase() + val.slice(1) : "");

export function usePrintFields() {
  const student = useAccount("student");
  const [fields, setFields] = useState<Fields | null>(null);
  const [lockedFields, setLockedFields] = useState<Partial<Record<keyof Fields, Exclude<LockSource, "editable">>>>({});
  const [missingProfileFields, setMissingProfileFields] = useState<MissingProfileField[]>([]);
  const [prefillContacts, setPrefillContacts] = useState<PrefillContacts>({});

  useEffect(() => {
    if (!student?.student_id) return;
    let active = true;
    const id = encodeURIComponent(student.student_id);
    const parts = (student.name || "").trim().split(/\s+/);
    const fallbackKnown: Partial<Fields> = {
      firstName: parts.slice(0, -1).join(" ") || parts[0] || "",
      lastName: parts.length > 1 ? parts[parts.length - 1] : "",
      course: student.program ?? "",
      hours: student.required_hours ? String(Number(student.required_hours)) : "",
      company: student.company ?? "",
    };

    void Promise.all([
      fetch(`${API_URL}/api/students/${id}/form-prefill`, withStudentAuth())
        .then((response) => (response.ok ? (response.json() as Promise<FormPrefillResponse>) : null))
        .catch(() => null),
      readRecord<Partial<Fields>>("student", "print-forms").catch(() => null),
    ]).then(([prefill, typed]) => {
      if (!active) return;

      const serverValues: Partial<Fields> = { ...fallbackKnown };
      const locks: Partial<Record<keyof Fields, Exclude<LockSource, "editable">>> = {};

      // Profile fields are ALWAYS locked to Student Account Settings
      for (const key of Object.keys(LOCK_SOURCE) as (keyof Fields)[]) {
        if (LOCK_SOURCE[key] === "profile") locks[key] = "profile";
      }

      if (prefill) {
        const p = prefill.profile;
        const a = prefill.academics;
        const pl = prefill.placement;
        const c = prefill.contacts;

        serverValues.firstName = p.first_name || "";
        serverValues.middleName = p.middle_name || "";
        serverValues.lastName = [p.last_name, p.suffix].filter(Boolean).join(" ").trim();
        serverValues.age = p.age || "";
        serverValues.sex = capitalize(p.sex || "");
        serverValues.civilStatus = capitalize(p.civil_status || "");
        serverValues.contact = p.phone || "";
        serverValues.guardian = p.guardian_name || "";
        serverValues.currentAddress = p.current_address || "";
        serverValues.homeAddress = p.home_address || "";

        serverValues.course = a.course || serverValues.course || "";
        serverValues.major = a.major || "";
        serverValues.yearSection = a.year_section || "";
        serverValues.hours = a.required_hours ? String(Number(a.required_hours)) : serverValues.hours || "";

        serverValues.company = pl.company_name || serverValues.company || "";
        serverValues.companyAddress = pl.company_address || "";
        serverValues.companyHead = pl.company_head || "";
        serverValues.companyContact = pl.company_contact || "";
        serverValues.companyRep = c.supervisor?.name || "";
        serverValues.from = pl.start_date || a.term_start || "";
        serverValues.to = pl.end_date || a.term_end || "";
        serverValues.instructor = c.instructor?.name || "";
        serverValues.jobDescription = pl.job_description || "";

        setMissingProfileFields(prefill.missing_profile_fields ?? []);
        setPrefillContacts({
          coordinatorName: c.coordinator?.name || undefined,
          directorName: c.director?.name || undefined,
          instructorName: c.instructor?.name || undefined,
          supervisorName: c.supervisor?.name || undefined,
        });
      }

      // Lock any "system" field that the backend populated with a non-empty value
      for (const key of Object.keys(LOCK_SOURCE) as (keyof Fields)[]) {
        if (LOCK_SOURCE[key] === "system" && String(serverValues[key] ?? "").trim()) {
          locks[key] = "system";
        }
      }

      // Merge precedence: local typed values NEVER overwrite locked profile/system fields
      const merged: Fields = { ...EMPTY, ...(typed ?? {}) };
      for (const key of Object.keys(LOCK_SOURCE) as (keyof Fields)[]) {
        if (locks[key]) {
          merged[key] = serverValues[key] ?? "";
        } else if (!String(merged[key] ?? "").trim() && String(serverValues[key] ?? "").trim()) {
          merged[key] = serverValues[key] ?? "";
        }
      }

      setLockedFields(locks);
      setFields(merged);
    });

    return () => {
      active = false;
    };
  }, [student?.student_id, student?.name, student?.program, student?.required_hours, student?.company]);

  const change = useCallback(
    (key: keyof Fields, value: string) => {
      if (lockedFields[key]) return;
      setFields((current) => {
        if (!current) return current;
        const next = { ...current, [key]: value };
        void saveRecord("student", "print-forms", next).catch(() => undefined);
        return next;
      });
    },
    [lockedFields]
  );

  return { fields, change, lockedFields, missingProfileFields, prefillContacts };
}

const nameOf = (fields: Fields | null, header: TimeRecordHeaderData | null) =>
  header?.trainee.name || [fields?.firstName, fields?.middleName ? `${fields.middleName.trim()[0]}.` : "", fields?.lastName].filter(Boolean).join(" ");

/** The days worked, as the Time Frame lists them: the verified days, oldest first. */
export function timeframeFrom(logs: AttendanceLog[], header: TimeRecordHeaderData | null, fields: Fields | null): TimeframeData {
  const days = logs
    .filter((log) => log.time_in && log.status === "Verified")
    .map((log) => ({ day: logDateKey(log), hours: Number(log.hours) || 0 }))
    .sort((a, b) => a.day.localeCompare(b.day));
  const yearCourse = [fields?.yearSection, fields?.course || header?.trainee.program].filter(Boolean).join(" - ") || header?.trainee.block || "";
  return {
    name: nameOf(fields, header),
    yearCourse,
    company: fields?.company || header?.trainee.company || "",
    companyAddress: fields?.companyAddress ?? "",
    hours: fields?.hours || (header?.trainee.required_hours ? String(header.trainee.required_hours) : ""),
    days,
    representative: fields?.companyRep || header?.trainee.supervisor || "",
  };
}

export type JournalWeek = { week_start: string; activities: string; learnings: string; status?: string; template_version_id?: number | null };

/** The weekly reports, oldest first, as the Weekly Report's rows. */
export function weeklyFrom(journals: JournalWeek[], logs: AttendanceLog[], header: TimeRecordHeaderData | null, fields: Fields | null): WeeklyData {
  const worked = logs.filter((log) => log.time_in).map(logDateKey).sort();
  const weeks = [...journals].sort((a, b) => a.week_start.localeCompare(b.week_start));
  return {
    name: nameOf(fields, header),
    instructor: fields?.instructor ?? "",
    company: fields?.company || header?.trainee.company || "",
    jobDescription: fields?.jobDescription ?? "",
    start: worked[0],
    end: worked[worked.length - 1],
    hours: fields?.hours || (header?.trainee.required_hours ? String(header.trainee.required_hours) : ""),
    weeks: weeks.map((week, index) => ({ label: `Week ${index + 1}\n(${weekRange(week.week_start, worked)})`, tasks: week.activities ?? "", learned: week.learnings ?? "" })),
    supervisor: header?.trainee.supervisor || fields?.companyRep || "",
  };
}

/** The trainee's weekly reports (kept for offline use like the Weekly reports page). */
export function useJournals(enabled = true) {
  const student = useAccount("student");
  const [journals, setJournals] = useState<JournalWeek[] | null>(null);
  useEffect(() => {
    if (!enabled || !student?.student_id) return;
    let active = true;
    savedFetch("student", "journals", `${API_URL}/api/journals/student/${encodeURIComponent(student.student_id)}`, withStudentAuth())
      .then((response) => (response.ok ? response.json() : { journals: [] }))
      .then((data) => active && setJournals(data.journals || []))
      .catch(() => active && setJournals([]));
    return () => {
      active = false;
    };
  }, [enabled, student?.student_id]);
  return journals;
}
