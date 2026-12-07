// The sample trainee a form preview is filled with (Plan A, Task 4; design A §5 step 9).
//
// Fixture data only: made-up names that cannot be mistaken for a real person, typed
// here and never read from the database. A preview shown to the approver must never
// carry a real trainee's details.
//
// Shared by the server and the PWA (my-pwa imports this folder as @forms-core), so it
// uses nothing Node-only and imports nothing outside this folder.

import type { FillData } from "./fill";
import { INPUT_SOURCE, type FieldSchema } from "./sources";

/** Every record source a form may read (sources.ts), with made-up values. */
export const SAMPLE_RECORDS = Object.freeze({
  student: {
    name: "SAMPLE, Trainee P.",
    first_name: "Sample",
    middle_name: "Preview",
    last_name: "Trainee",
    age: 21,
    sex: "Female",
    civil_status: "Single",
    contact_number: "0900 000 0000",
    course: "BS Sample Course",
    major: "Sample Major",
    year_section: "4-A (sample)",
    year_course: "4th Year, BS Sample Course",
    home_address: "1 Sample Street, Sample Town",
    current_address: "1 Sample Street, Sample Town",
    guardian_name: "Sample Guardian",
    instructor_name: "Sample Instructor",
  },
  deployment: {
    start_date: "January 5, 2026",
    end_date: "April 30, 2026",
    required_hours: 486,
    hours_rendered: 120,
    job_description: "Sample duties for the preview.",
  },
  company: {
    name: "Sample Company (preview only)",
    address: "2 Example Avenue, Sample City",
    contact_number: "(000) 000 0000",
    head: "Sample Company Head",
    head_position: "Sample Manager",
  },
  department: { name: "Sample Department" },
  supervisor: { name: "Sample Supervisor" },
  campus: {
    name: "Sample Campus",
    ced_name: "Sample Campus Executive Director",
    coordinator_name: "Sample OJT Coordinator",
  },
  term: { name: "Sample Term 2026" },
  weeks: [1, 2, 3].map((n) => ({
    dates: `Week ${n} (sample dates)`,
    tasks: `Sample tasks of week ${n}.`,
    learned: `Sample learning of week ${n}.`,
  })),
  days: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"].map((day, i) => ({
    date: `January ${5 + i}, 2026`,
    day,
    hours: 8,
  })),
});

const SAMPLE_INPUT: Record<string, string | number> = {
  text: "Sample answer",
  date: "January 5, 2026",
  number: 8,
  checkbox: "✓",
  loop: "",
};

/** The fill data for a preview: the sample records, and a typed-in value for each {{input.*}} field of the schema. */
export function sampleFillData(schema: FieldSchema): FillData {
  const input: Record<string, string | number> = {};
  for (const field of schema) {
    if (field.source !== INPUT_SOURCE || !field.name.startsWith(`${INPUT_SOURCE}.`)) continue;
    const key = field.name.slice(INPUT_SOURCE.length + 1);
    if (key && !key.includes(".")) input[key] = SAMPLE_INPUT[field.type] ?? SAMPLE_INPUT.text;
  }
  // A deep copy: the frozen fixture is never handed out to be changed.
  return { ...(JSON.parse(JSON.stringify(SAMPLE_RECORDS)) as FillData), input };
}
