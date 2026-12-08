import { useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import Icon from "../../../components/Icon";
import { Button, Card, FormError, FormField } from "../../../components/ui";
import AdminLayout from "../../../layouts/AdminLayout";
import { formatFileSize } from "../../../lib/files";
import { ChangesSection, PreviewSection, Section, SubmitSection } from "./DiffView";
import { plainError, templatesCall, type ChangeReport, type Failure, type Version } from "./api";

/*
|--------------------------------------------------------------------------
| UPLOAD A NEW VERSION OF A FORM (Plan A, Task 9; design A §5)
|--------------------------------------------------------------------------
|
| The IT Administrator chooses the Word file and says what changed. The
| server runs every check (a real .docx, no macros, embedded objects or
| outside links, within the size limits, stored under a new name, the virus
| scan when it is switched on, the placeholders read); the page shows each
| one passed or, for a refused file, which one failed and why. A file that
| passes is a draft: its change report against the version in force and its
| sample preview follow, then "Send for approval".
|
*/

type Step = { id: string; label: string; reasons: string[] };

/** The checks, and the refusal reasons that belong to each. */
const STEPS: Step[] = [
  { id: "type", label: "A Word .docx file", reasons: ["not_docx", "not_zip", "wrong_content_type"] },
  {
    id: "content",
    label: "No macros, embedded objects or links to outside files",
    reasons: ["macro", "ole", "activex", "external_relationship", "remote_template", "alt_chunk", "dtd", "bad_xml", "script_in_image"],
  },
  { id: "size", label: "Within the size limits (10 MB, no hidden bulk)", reasons: ["too_large", "too_many_entries", "zip_bomb", "path_traversal"] },
  { id: "scan", label: "Virus scan (when it is switched on)", reasons: ["virus"] },
  { id: "store", label: "Saved under a new name; your file name is not kept", reasons: [] },
];

/** Each refusal reason in one plain sentence; the server's own words stay behind "Details" (T9 N2). */
const REASON_WORDS: Record<string, string> = {
  not_docx: "This is not a Word .docx file. Save it from Word as a .docx.",
  not_zip: "The file could not be opened as a Word .docx file. It may be damaged; save it again from Word.",
  wrong_content_type: "The file is not a Word document inside, whatever its name says. Save it from Word as a .docx.",
  macro: "The file contains macros. Save it from Word as a plain .docx (not .docm).",
  ole: "The file contains an embedded object (for example a spreadsheet or another file). Remove it in Word.",
  activex: "The file contains ActiveX controls. Remove them in Word.",
  external_relationship: "The file links to something outside it. Remove the link in Word.",
  remote_template: "The file is attached to a template elsewhere. Remove the attached template in Word.",
  alt_chunk: "The file has another document embedded inside it. Paste the content in as ordinary text instead.",
  dtd: "The file has markup Word does not write. Save it again from Word.",
  bad_xml: "Part of the file could not be read. Save it again from Word.",
  script_in_image: "A picture in the file contains a script. Replace the picture.",
  too_large: "The file is larger than 10 MB. Make it smaller, for example by compressing its pictures.",
  too_many_entries: "The file has far more parts inside than a form needs. Save it again from Word.",
  zip_bomb: "The file grows far too large when opened. Save it again from Word.",
  path_traversal: "The file is built in a way Word never does. Save it again from Word.",
  virus: "The virus scan did not pass the file, or could not run. Check the file and try again.",
};

type Outcome = { state: "passed" | "failed" | "attention" | "waiting"; note?: string; detail?: string };

function CheckList({ outcomes }: { outcomes: { label: string; outcome: Outcome }[] }) {
  const words = { passed: "Passed", failed: "Failed", attention: "Needs attention", waiting: "Not reached" } as const;
  const tone = {
    passed: "text-(--status-success-ink)",
    failed: "text-(--status-late-ink)",
    attention: "text-(--status-warning-ink)",
    waiting: "text-slate-500",
  } as const;
  const icon = { passed: "check", failed: "close", attention: "alert", waiting: "clock" } as const;
  return (
    <ol className="space-y-2" aria-label="Checks on the file">
      {outcomes.map(({ label, outcome }) => (
        <li key={label} className="flex items-start gap-3 text-[15px]">
          <Icon name={icon[outcome.state]} size={18} className={`mt-0.5 shrink-0 ${tone[outcome.state]}`} />
          <span className="min-w-0">
            <span className="text-slate-900">{label}</span>
            <span className={`ml-2 text-sm font-semibold ${tone[outcome.state]}`}>{words[outcome.state]}</span>
            {outcome.note && <span className="block break-words text-sm text-slate-600">{outcome.note}</span>}
            {outcome.detail && (
              <details className="mt-1 text-sm text-slate-600">
                <summary className="cursor-pointer font-medium text-slate-700">Details</summary>
                <span className="mt-1 block break-words">{outcome.detail}</span>
              </details>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}

export default function AdminUploadWizard() {
  const { code = "" } = useParams();
  const navigate = useNavigate();
  const [file, setFile] = useState<File | null>(null);
  const [summary, setSummary] = useState("");
  const [number, setNumber] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refusal, setRefusal] = useState<{ reason: string; message: string } | null>(null);
  const [draft, setDraft] = useState<Version | null>(null);
  const [report, setReport] = useState<ChangeReport | null>(null);
  const result = useRef<HTMLHeadingElement>(null);

  const upload = async () => {
    if (!file || !summary.trim()) return;
    setBusy(true);
    setError("");
    setRefusal(null);
    try {
      const form = new FormData();
      form.append("file", file, file.name);
      form.append("change_summary", summary.trim());
      if (number.trim()) form.append("version", number.trim());
      const answer = await templatesCall<{ version: Version }>("admin", `/api/templates/${encodeURIComponent(code)}/versions`, { method: "POST", body: form });
      setDraft(answer.version);
      window.requestAnimationFrame(() => result.current?.focus());
    } catch (uploadError) {
      const failure = uploadError as Failure & { details?: { reason?: string } };
      if (failure.code === "REJECTED") {
        setRefusal({ reason: failure.details?.reason ?? "", message: failure.message });
        window.requestAnimationFrame(() => result.current?.focus());
      } else setError(plainError(uploadError));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Each check's outcome: all passed for a draft. For a refused file only the check that failed is
   * shown, as Failed; the server stops at the first refusal and does not run them in this list's
   * order (the zip's structure comes first), so no other check can be called Passed (T9 N2).
   */
  const outcomes = (() => {
    if (draft) {
      const fields = draft.field_schema ?? [];
      const unknown = fields.filter((f) => f.unknownSource || f.unsupportedTag).map((f) => `{{${f.name}}}`);
      return [
        ...STEPS.map((step) => ({ label: step.label, outcome: { state: "passed" } as Outcome })),
        {
          label: "Placeholders read",
          outcome: (unknown.length
            ? { state: "attention", note: `The app cannot fill ${unknown.join(", ")}. Fix them in Word and upload again.` }
            : { state: "passed", note: `${fields.length} ${fields.length === 1 ? "field" : "fields"} found.` }) as Outcome,
        },
      ];
    }
    if (refusal) {
      const failedAt = Math.max(0, STEPS.findIndex((step) => step.reasons.includes(refusal.reason)));
      const plain = REASON_WORDS[refusal.reason];
      return [
        ...STEPS.map((step, index) => ({
          label: step.label,
          outcome: (index === failedAt
            ? plain
              ? { state: "failed", note: plain, detail: refusal.message }
              : { state: "failed", note: refusal.message }
            : { state: "waiting" }) as Outcome,
        })),
        { label: "Placeholders read", outcome: { state: "waiting" } as Outcome },
      ];
    }
    return null;
  })();

  return (
    <AdminLayout title={`Upload a new version of ${code}`}>
      <div className="max-w-4xl space-y-4">
        <Link to={`/admin/templates/${encodeURIComponent(code)}`} className="inline-flex min-h-11 items-center text-sm font-semibold text-psu-700 underline-offset-2 hover:underline">
          Every version of {code}
        </Link>
        {!draft && (
          <Card>
            <form
              className="max-w-xl space-y-4 p-4 sm:p-5"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                void upload();
              }}
            >
              <p className="text-sm text-slate-700">
                Use PSU's own Word file, with the blanks the app fills written as placeholders such as {"{{student.name}}"}. Nothing goes into force until the OJT Director approves it.
              </p>
              <FormField label="Word file (.docx)" htmlFor="template-file" hint={file ? `${file.name}, ${formatFileSize(file.size)}` : "Up to 10 MB."}>
                <input
                  id="template-file"
                  type="file"
                  accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                  className="field py-2"
                  onChange={(event) => {
                    setFile(event.target.files?.[0] ?? null);
                    setRefusal(null);
                  }}
                />
              </FormField>
              <FormField label="What changed" htmlFor="template-summary" hint="Faculty read this when they are told about the new version.">
                <textarea id="template-summary" className="field min-h-20" maxLength={2000} value={summary} onChange={(event) => setSummary(event.target.value)} />
              </FormField>
              <FormField label="Version number" htmlFor="template-number" optional hint="Leave it empty for the next one (1.1 after 1.0).">
                <input id="template-number" className="field max-w-32" inputMode="decimal" placeholder="1.1" value={number} onChange={(event) => setNumber(event.target.value)} />
              </FormField>
              <FormError message={error} />
              <Button type="submit" icon="upload" busy={busy} busyLabel="Checking" disabled={!file || !summary.trim()}>
                Upload and check
              </Button>
            </form>
          </Card>
        )}
        {outcomes && (
          <Section title="Checks">
            <h3 ref={result} tabIndex={-1} className="mb-3 text-[15px] font-semibold text-slate-900 outline-none">
              {draft ? `${code} v${draft.version} is a draft` : "The file was refused"}
            </h3>
            <CheckList outcomes={outcomes} />
            {refusal && <p className="mt-3 text-sm text-slate-700">Fix the file in Word, save it as .docx and choose it again above.</p>}
          </Section>
        )}
        {draft && (
          <>
            <ChangesSection role="admin" code={code} version={draft.version} onReport={setReport} />
            <PreviewSection role="admin" code={code} version={draft.version} hasFile={draft.has_file} />
            <SubmitSection code={code} row={draft} report={report} onDone={() => navigate(`/admin/templates/${encodeURIComponent(code)}`)} />
          </>
        )}
      </div>
    </AdminLayout>
  );
}
