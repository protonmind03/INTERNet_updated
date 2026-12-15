import { isWeighted, ojtGrade } from "../../../lib/ojtGrade";
import { formatPhDay } from "../../../lib/phTime";
import type { FillData } from "../../../lib/formsCore";
import { FEEDBACK_CRITERIA } from "../../../lib/traineeRecord";
import { formDate, type LibraryVersion } from "../../../lib/formLibrary";
import { campusOf, printedDay, type DocMeta, type Fields } from "./formModel";
import { longDay, type EvaluationData, type FeedbackData, type TimeframeData, type WeeklyData } from "./recordForms";

/*
|--------------------------------------------------------------------------
| WHAT A LIBRARY FORM IS FILLED WITH (Plan A, Task 7)
|--------------------------------------------------------------------------
|
| The same answers the app's own layouts print (forms/formModel.ts and
| forms/recordForms.ts), named the way the official Word files name their
| blanks (forms-core sources: {{student.name}}, {{company.address}},
| {{input.res_cert_no}}, {{#days}}...{{/days}}). A blank the file has and the
| record does not know prints empty, as on the paper form.
|
*/

const CHECK = "✓";

function fullName(f: Pick<Fields, "firstName" | "middleName" | "lastName">): string {
  return [f.firstName, f.middleName ? `${f.middleName.trim()[0]}.` : "", f.lastName].filter(Boolean).join(" ").trim();
}

/** The pre-OJT forms (FM-AA-INT-01, 02, 03, 18 and the release form): the answers of Fill and print. */
export function fieldsData(
  f: Fields,
  campus?: string,
  contacts?: { coordinatorName?: string; directorName?: string }
): FillData {
  return {
    campus: {
      name: campusOf(campus),
      ...(contacts?.coordinatorName ? { coordinator_name: contacts.coordinatorName } : {}),
      ...(contacts?.directorName ? { ced_name: contacts.directorName } : {}),
    },
    student: {
      name: fullName(f),
      first_name: f.firstName,
      middle_name: f.middleName,
      last_name: f.lastName,
      age: f.age,
      sex: f.sex,
      civil_status: f.civilStatus,
      contact_number: f.contact,
      course: f.course,
      major: f.major,
      year_section: f.yearSection,
      year_course: [f.yearSection, f.course].filter(Boolean).join(" - "),
      home_address: f.homeAddress,
      current_address: f.currentAddress,
      guardian_name: f.guardian,
      instructor_name: f.instructor,
    },
    deployment: { required_hours: f.hours, start_date: printedDay(f.from), end_date: printedDay(f.to), job_description: f.jobDescription },
    company: { name: f.company, address: f.companyAddress, head: f.companyHead, contact_number: f.companyContact },
    supervisor: { name: f.companyRep },
    input: {
      signed_place: f.signedPlace,
      res_cert_no: f.resCertNo,
      res_cert_date: f.resCertDate,
      res_cert_place: f.resCertPlace,
      release_date: f.releaseDate,
      company_representative: f.companyRep,
    },
  };
}

/** FM-AA-INT-17: every verified day, with the total. */
export function timeframeData(d: TimeframeData, campus?: string, instructorName?: string): FillData {
  const total = Math.round(d.days.reduce((sum, item) => sum + item.hours, 0) * 100) / 100;
  return {
    campus: { name: campusOf(campus) },
    student: { name: d.name, year_course: d.yearCourse, ...(instructorName ? { instructor_name: instructorName } : {}) },
    company: { name: d.company, address: d.companyAddress },
    deployment: { required_hours: d.hours, hours_rendered: total },
    supervisor: { name: d.representative ?? "" },
    days: d.days.map((item) => ({ date: longDay(item.day), day: formatPhDay(item.day, { weekday: "long" }), hours: Math.round(item.hours * 100) / 100 })),
  };
}

/** FM-AA-INT-19: a row per week (the form numbers its rows: weeks.0, weeks.1...). */
export function weeklyData(d: WeeklyData, campus?: string): FillData {
  return {
    campus: { name: campusOf(campus) },
    student: { name: d.name, instructor_name: d.instructor },
    company: { name: d.company },
    deployment: { job_description: d.jobDescription, start_date: longDay(d.start), end_date: longDay(d.end), required_hours: d.hours },
    supervisor: { name: d.supervisor ?? "" },
    weeks: d.weeks.map((week) => ({ dates: week.label.replace(/\n/g, " "), tasks: week.tasks, learned: week.learned })),
  };
}

/** FM-AA-INT-20: a tick in the column of each rating ({{input.aligned_5}} for "Strongly Agree"). */
export function feedbackData(d: FeedbackData, campus?: string): FillData {
  const input: Record<string, string> = { problems: d.problems, concerns: d.concerns, date: longDay(d.date) };
  for (const criterion of FEEDBACK_CRITERIA) {
    for (let value = 1; value <= 5; value += 1) input[`${criterion.key}_${value}`] = d.ratings[criterion.key] === value ? CHECK : "";
  }
  return {
    campus: { name: campusOf(campus) },
    student: { name: d.name, course: d.course },
    department: { name: d.department },
    company: { name: d.company },
    input,
  };
}

/** FM-AA-INT-13's termination boxes, as its blanks name them, with the reason the record keeps. */
const TERMINATED: [string, string][] = [
  ["terminated_lack_of_work", "Lack of work only"],
  ["terminated_absences", "Too many absences and tardiness"],
  ["terminated_company_rules", "Violation of company rules"],
  ["terminated_disrespect", "Disrespectful to co-trainee or personnel"],
  ["terminated_work_habits", "Unfavorable work habits and practices"],
  ["terminated_no_interest", "Does not demonstrate interest and desire to learn"],
  ["terminated_altercation", "Altercation on the job"],
];

/**
 * FM-AA-INT-13: the points of each competency A-H in its REMARKS cell, the OJT grade and the
 * boxes at the foot. null when the evaluation is not on the official form's eight weighted
 * competencies (an older form): that one keeps the app's own layout.
 */
export function evaluationData(d: EvaluationData, campus?: string): FillData | null {
  const { evaluation } = d;
  const { criteria, scale_max: scale } = evaluation.form_snapshot;
  if (criteria.length !== 8 || !isWeighted(criteria)) return null;
  const outcome = evaluation.outcome ?? {};
  const terminated = outcome.terminated ?? [];
  const graded = evaluation.grade ?? ojtGrade(criteria, evaluation.ratings, scale)?.grade ?? null;
  const input: Record<string, string> = {
    ojt_grade: graded !== null ? Number(graded).toFixed(2) : "",
    terminated_other: outcome.other ? CHECK : "",
    terminated_other_reason: outcome.other ?? "",
    employ_in_future: outcome.employ ? CHECK : "",
    needs_improvement: outcome.improve ? CHECK : "",
  };
  criteria.forEach((criterion, index) => {
    const rating = evaluation.ratings[criterion.key];
    input[`points_${"abcdefgh"[index]}`] = rating ? (Math.round(rating * (criterion.weight ?? 0)) / 100).toFixed(1) : "";
  });
  for (const [blank, reason] of TERMINATED) input[blank] = terminated.includes(reason) ? CHECK : "";
  return {
    campus: { name: campusOf(campus) },
    student: { name: d.name },
    company: { name: d.company, address: d.companyAddress },
    deployment: { required_hours: d.hours ?? "", start_date: longDay(d.started), end_date: longDay(d.ended) },
    supervisor: { name: evaluation.supervisor_name },
    input,
  };
}

/** The form's meta with the revision and date of the version in force, when there is one (the sheet's header). */
/**
 * The version to print the Weekly Report (FM-AA-INT-19) on, as FormButtons' `pinned`: it
 * prints many weeks at once, so the pin of the newest week included (null, made before
 * the library: the app's own layout); with no week yet, the version in force (undefined).
 */
export function weeklyPin(journals: { week_start: string; template_version_id?: number | null }[]): number | null | undefined {
  if (journals.length === 0) return undefined;
  const newest = journals.reduce((latest, week) => (week.week_start > latest.week_start ? week : latest));
  return newest.template_version_id ?? null;
}

export function libraryMeta(meta: DocMeta, version: LibraryVersion | null | undefined): DocMeta {
  if (!version || !meta.code) return meta;
  return { ...meta, code: { code: meta.code.code, rev: version.psu_revision || meta.code.rev, date: formDate(version.psu_revision_date) || meta.code.date } };
}
