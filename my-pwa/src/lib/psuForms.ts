/*
| The university's internship forms, as their codes, revisions and dates
| appear at the top right of each. The source of truth is the official
| .docx files in docs/ojt-processes/ (received December 2026); the backend
| test test/form-revisions.test.cjs fails when this list and their page
| headers disagree. components/PsuFormSheet.tsx prints them.
|
| Interim: the form template library (docs/launch/02-design/
| A-form-template-lifecycle.md) replaces this list.
*/

export type FormCode = { code: string; rev: string; date: string };

/** The codes as they appear on the university's forms. */
export const PSU_FORMS = {
  application: { code: "FM-AA-INT-01", rev: "Rev. 1", date: "14-Oct-2024" },
  unitsEarned: { code: "FM-AA-INT-02", rev: "Rev. 1", date: "14-Oct-2024" },
  consent: { code: "FM-AA-INT-03", rev: "Rev. 02", date: "14-Oct-2024" },
  endorsement: { code: "FM-AA-INT-06", rev: "Rev. 02", date: "14-Oct-2024" },
  evaluation: { code: "FM-AA-INT-13", rev: "Rev. 1", date: "14-Oct-2024" },
  release: { code: "FM-AA-INT-15", rev: "Rev. 1", date: "14-Oct-2024" },
  timeframe: { code: "FM-AA-INT-17", rev: "Rev. 1", date: "14-Oct-2024" },
  waiver: { code: "FM-AA-INT-18", rev: "Rev. 1", date: "14-Oct-2024" },
  weeklyReport: { code: "FM-AA-INT-19", rev: "Rev. 1", date: "14-Oct-2024" },
  feedback: { code: "FM-AA-INT-20", rev: "Rev. 1", date: "14-Oct-2024" },
} satisfies Record<string, FormCode>;
