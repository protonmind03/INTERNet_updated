import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Callout } from "../../../components/display";
import { Button, Card, ErrorNotice, FormError, FormField, SkeletonRows, StatusBadge } from "../../../components/ui";
import AdminLayout from "../../../layouts/AdminLayout";
import { formatDate } from "../../../lib/format";
import { useAccount } from "../../../lib/session";
import { toast } from "../../../lib/toast";
import {
  allMapped,
  approvalRight,
  downloadVersion,
  manilaDateTime,
  manilaInstant,
  manilaPast,
  manilaToday,
  mappingsOf,
  plainError,
  publishWords,
  startFields,
  STATUS_TONE,
  statusWords,
  templatesCall,
  versionPath,
  type ChangeReport,
  type History,
  type MappingChoice,
  type Reviewer,
  type Version,
} from "./api";

/*
|--------------------------------------------------------------------------
| ONE VERSION: CHANGES, PREVIEW, DECISION (Plan A, Task 9; design A §5, §6)
|--------------------------------------------------------------------------
|
| In this order, always: what changed against the version in force (the
| change report, and whether a field still in use would be dropped), then
| the form filled with the made-up trainee, then what can be done with it:
|
|   a draft (IT Administrator)      send it for approval, with a start date
|                                   and a mapping for every dropped field
|   waiting (Director; an admin     publish now or on a date: typed
|   only as the flagged fallback    "PUBLISH <code> v<version>" and a reason
|   while no Director is active)    of 10 characters or more, or send it back
|
| The uploader never gets the decision (D-03, ruling I2): the screen hides
| it, and the server refuses it anyway. The sections are exported for the
| upload wizard, which shows the first two right after the checks.
|
*/

/** A titled part of the page, named by its heading for screen readers. */
export function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  const id = useId();
  return (
    <Card className="overflow-hidden">
      <section aria-labelledby={id}>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
          <h2 id={id} className="text-[16px] font-bold text-slate-900">
            {title}
          </h2>
          {aside}
        </div>
        <div className="px-4 py-4">{children}</div>
      </section>
    </Card>
  );
}

/** The change report against the version in force. */
export function ChangesSection({ role, code, version, onReport }: { role: Reviewer; code: string; version: string; onReport?: (report: ChangeReport) => void }) {
  const [report, setReport] = useState<ChangeReport | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    templatesCall<ChangeReport>(role, `${versionPath(code, version)}/diff`, { signal: controller.signal })
      .then((data) => {
        setReport(data);
        setError("");
        onReport?.(data);
      })
      .catch((loadError) => {
        if (!controller.signal.aborted) setError(plainError(loadError, "The change report could not be made."));
      });
    return () => controller.abort();
  }, [role, code, version, reload, onReport]);

  return (
    <Section title="What changed">
      {error ? (
        <ErrorNotice message={error} onRetry={() => setReload((n) => n + 1)} />
      ) : !report ? (
        <SkeletonRows rows={3} />
      ) : (
        <div className="space-y-3">
          <p className="text-sm text-slate-600">{report.against ? `Compared with v${report.against.version}, the version in force.` : "Nothing is in force yet, so there is nothing to compare with."}</p>
          <ul className="list-disc space-y-1 pl-5 text-[15px] text-slate-900">
            {report.lines.map((line) => (
              <li key={line} className="break-words">
                {line}
              </li>
            ))}
          </ul>
          {report.publishBlock.blocked && (
            <Callout icon="alert" tone="warning">
              Forms being filled now use {report.publishBlock.fields.map((f) => `{{${f}}}`).join(", ")}, which this version drops. Each needs a field of this version to carry it over (or none) before it can go into force.
            </Callout>
          )}
        </div>
      )}
    </Section>
  );
}

/** The version filled with the made-up trainee, drawn where no script runs and nothing loads from outside. */
export function PreviewSection({ role, code, version, hasFile }: { role: Reviewer; code: string; version: string; hasFile: boolean }) {
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!hasFile) return;
    const controller = new AbortController();
    templatesCall<{ html: string }>(role, `${versionPath(code, version)}/preview`, { signal: controller.signal })
      .then((data) => {
        setHtml(data.html);
        setError("");
      })
      .catch((loadError) => {
        if (!controller.signal.aborted) setError(plainError(loadError, "The preview could not be made."));
      });
    return () => controller.abort();
  }, [role, code, version, hasFile, reload]);

  const page = useMemo(
    () =>
      html === null
        ? ""
        : `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sample</title><style>
body{font:14px/1.5 system-ui,sans-serif;color:#1e293b;margin:16px;overflow-wrap:anywhere}
table{border-collapse:collapse;max-width:100%}td,th{border:1px solid #cbd5e1;padding:4px 6px;vertical-align:top}
img{max-width:100%;height:auto}p{margin:0 0 6px}</style></head><body>${html}</body></html>`,
    [html]
  );

  const save = async () => {
    setSaving(true);
    try {
      await downloadVersion(role, code, version, true);
    } catch (saveError) {
      toast.error(plainError(saveError, "The sample could not be downloaded."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Section
      title="Sample preview"
      aside={
        hasFile ? (
          <Button size="sm" variant="secondary" icon="download" busy={saving} onClick={() => void save()}>
            Sample .docx
          </Button>
        ) : undefined
      }
    >
      {!hasFile ? (
        <p className="text-sm text-slate-700">This version's file is not on the server, so it cannot be previewed. Restore it from its backup to preview it.</p>
      ) : error ? (
        <ErrorNotice message={error} onRetry={() => setReload((n) => n + 1)} />
      ) : html === null ? (
        <SkeletonRows rows={4} />
      ) : (
        <>
          <p className="mb-3 text-sm text-slate-600">Filled with a made-up trainee, never a real record. The layout is a rough view; the .docx is exact.</p>
          <iframe
            title={`Sample preview of ${code} v${version}`}
            sandbox=""
            srcDoc={page}
            className="h-[60vh] max-h-[640px] min-h-[320px] w-full rounded-lg border border-slate-200 bg-white"
          />
        </>
      )}
    </Section>
  );
}

/**
 * One select per field still in use that a publish would drop: a field of the version going into
 * force, or nothing. Shared by Send for approval and Roll back (T9 M2), which the server checks alike.
 */
export function MappingFields({
  blocked,
  names,
  choices,
  onChange,
  idPrefix,
  legend = "Carry over the dropped fields",
}: {
  blocked: string[];
  names: string[];
  choices: MappingChoice;
  onChange: (next: MappingChoice) => void;
  idPrefix: string;
  legend?: string;
}) {
  if (blocked.length === 0) return null;
  return (
    <fieldset className="space-y-3">
      <legend className="mb-1 text-sm font-medium text-slate-700">{legend}</legend>
      {blocked.map((field) => (
        <FormField key={field} label={`{{${field}}} becomes`} htmlFor={`${idPrefix}-${field}`}>
          <select
            id={`${idPrefix}-${field}`}
            className="field"
            value={choices[field] ?? "?"}
            onChange={(e) => {
              const value = e.target.value;
              const next = { ...choices };
              if (value === "?") delete next[field];
              else next[field] = value;
              onChange(next);
            }}
          >
            <option value="?">Choose…</option>
            <option value="">Nothing (leave it out)</option>
            {names.map((name) => (
              <option key={name} value={name}>{`{{${name}}}`}</option>
            ))}
          </select>
        </FormField>
      ))}
    </fieldset>
  );
}

/** "Choose a time later than now", under date fields whose time has passed (T9 N3). */
function PastTime({ past }: { past: boolean }) {
  if (!past) return null;
  return <p className="pl-6 text-sm font-medium text-red-700">Choose a time later than now.</p>;
}

/** Draft -> waiting for approval: an optional start date, and a mapping for each field in use that this version drops. */
export function SubmitSection({ code, row, report, onDone }: { code: string; row: Version; report: ChangeReport | null; onDone: () => void }) {
  const [when, setWhen] = useState<"approval" | "date">("approval");
  const start = startFields(null);
  const [date, setDate] = useState(start.date);
  const [time, setTime] = useState(start.time);
  const [mappings, setMappings] = useState<MappingChoice>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const blocked = report?.publishBlock.blocked ? report.publishBlock.fields : [];
  const names = (row.field_schema ?? []).map((f) => f.name);
  const problems = (row.field_schema ?? []).filter((f) => f.unknownSource || f.unsupportedTag);
  const mapped = allMapped(blocked, mappings);
  const past = when === "date" && manilaPast(date, time);
  const dateReady = when === "approval" || (Boolean(date && time) && !past);

  const send = async () => {
    setError("");
    setBusy(true);
    try {
      await templatesCall("admin", `${versionPath(code, row.version)}/submit`, {
        method: "POST",
        body: {
          effective_at: when === "date" ? manilaInstant(date, time) : null,
          mappings: mappingsOf(blocked, mappings),
        },
      });
      toast.success(`${code} v${row.version} is sent for approval.`);
      onDone();
    } catch (sendError) {
      setError(plainError(sendError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title="Send for approval">
      <div className="max-w-xl space-y-4">
        {problems.length > 0 ? (
          <Callout icon="alert" tone="warning">
            The app cannot fill {problems.map((f) => `{{${f.name}}}`).join(", ")}. Fix those placeholders in Word and upload the file again.
          </Callout>
        ) : (
          <p className="text-sm text-slate-700">The OJT Director reads the changes and the preview, then publishes it or sends it back.</p>
        )}
        <fieldset className="space-y-2">
          <legend className="mb-1 text-sm font-medium text-slate-700">When it should go into force</legend>
          <label className="flex min-h-11 items-center gap-2 text-sm text-slate-800">
            <input type="radio" name="submit-when" checked={when === "approval"} onChange={() => setWhen("approval")} />
            As soon as it is approved
          </label>
          <label className="flex min-h-11 items-center gap-2 text-sm text-slate-800">
            <input type="radio" name="submit-when" checked={when === "date"} onChange={() => setWhen("date")} />
            From a date I suggest
          </label>
          {when === "date" && (
            <div className="flex flex-wrap gap-3 pl-6">
              <FormField label="Date" htmlFor="submit-date">
                <input id="submit-date" type="date" className="field" min={manilaToday()} value={date} onChange={(e) => setDate(e.target.value)} />
              </FormField>
              <FormField label="Time (Manila)" htmlFor="submit-time" hint="Daytime, so notices do not go out at night.">
                <input id="submit-time" type="time" className="field" value={time} onChange={(e) => setTime(e.target.value)} />
              </FormField>
            </div>
          )}
          <PastTime past={past} />
        </fieldset>
        <MappingFields blocked={blocked} names={names} choices={mappings} onChange={setMappings} idPrefix="map" />
        <FormError message={error} />
        <Button icon="check" busy={busy} busyLabel="Sending" disabled={problems.length > 0 || !mapped || !dateReady} onClick={() => void send()}>
          Send for approval
        </Button>
      </div>
    </Section>
  );
}

/** The decision on a version waiting for approval: publish (now or on a date), or send back to draft. */
export function DecisionSection({ role, code, row, fallback, onDone }: { role: Reviewer; code: string; row: Version; fallback: boolean; onDone: () => void }) {
  const words = publishWords(code, row.version);
  // T9 M1: the date proposed at submit (or set at approval) is where the fields start, never tomorrow over it.
  const start = startFields(row.effective_at);
  const [when, setWhen] = useState<"now" | "date">(row.effective_at && new Date(row.effective_at) > new Date() ? "date" : "now");
  const [date, setDate] = useState(start.date);
  const [time, setTime] = useState(start.time);
  const [typed, setTyped] = useState("");
  const [reason, setReason] = useState("");
  const [back, setBack] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"publish" | "reject" | null>(null);
  const approved = row.approved_at !== null;
  const dated = approved || when === "date";
  // T9 N3: a time already past would put it in force at once under a button that says Schedule.
  const past = dated && manilaPast(date, time);
  const valid = typed === words && reason.trim().length >= 10 && (!dated || (Boolean(date && time) && !past));

  const publish = async () => {
    setError("");
    setBusy("publish");
    try {
      const mode = approved || when === "date" ? "schedule" : "approve";
      // "Now" is a minute ago: a phone clock a little ahead of the server's must not schedule it instead.
      const effective = when === "date" || approved ? manilaInstant(date, time) : new Date(Date.now() - 60_000).toISOString();
      const answer = await templatesCall<{ version: Version }>(role, `${versionPath(code, row.version)}/${mode}`, {
        method: "POST",
        body: { confirm_text: typed, reason: reason.trim(), effective_at: effective },
      });
      toast.success(answer.version.status === "published" ? `${code} v${row.version} is published and in force.` : `${code} v${row.version} is scheduled for ${manilaDateTime(answer.version.effective_at)}.`);
      onDone();
    } catch (publishError) {
      setError(plainError(publishError));
    } finally {
      setBusy(null);
    }
  };

  const reject = async () => {
    setError("");
    setBusy("reject");
    try {
      await templatesCall(role, `${versionPath(code, row.version)}/reject`, { method: "POST", body: { reason: back.trim() } });
      toast.success(`${code} v${row.version} is back to draft.`);
      onDone();
    } catch (rejectError) {
      setError(plainError(rejectError));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Section title="Publish">
      <div className="max-w-xl space-y-4">
        {fallback && (
          <Callout icon="shield" tone="warning">
            Fallback approval: no OJT Director account is active, so an administrator who did not make this version may approve it. It is recorded as a fallback.
          </Callout>
        )}
        {approved && (
          <p className="text-sm text-slate-700">
            Approved {manilaDateTime(row.approved_at)}; it goes into force on {manilaDateTime(row.effective_at)}. Give a new date below, or send it back to draft.
          </p>
        )}
        {!approved && row.effective_at && <p className="text-sm text-slate-700">The administrator proposed: {manilaDateTime(row.effective_at)}.</p>}
        <fieldset className="space-y-2">
          <legend className="mb-1 text-sm font-medium text-slate-700">When it goes into force</legend>
          {!approved && (
            <label className="flex min-h-11 items-center gap-2 text-sm text-slate-800">
              <input type="radio" name="publish-when" checked={when === "now"} onChange={() => setWhen("now")} />
              Now
            </label>
          )}
          <label className="flex min-h-11 items-center gap-2 text-sm text-slate-800">
            <input type="radio" name="publish-when" checked={when === "date" || approved} onChange={() => setWhen("date")} />
            On a date
          </label>
          {(when === "date" || approved) && (
            <div className="flex flex-wrap gap-3 pl-6">
              <FormField label="Date" htmlFor="publish-date">
                <input id="publish-date" type="date" className="field" min={manilaToday()} value={date} onChange={(e) => setDate(e.target.value)} />
              </FormField>
              <FormField label="Time (Manila)" htmlFor="publish-time" hint="Daytime, so notices do not go out at night.">
                <input id="publish-time" type="time" className="field" value={time} onChange={(e) => setTime(e.target.value)} />
              </FormField>
            </div>
          )}
          <PastTime past={past} />
        </fieldset>
        <FormField label={`Type ${words} to confirm`} htmlFor="publish-words">
          <input
            id="publish-words"
            className="field font-mono"
            autoComplete="off"
            spellCheck={false}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            aria-invalid={typed !== "" && typed !== words ? true : undefined}
          />
        </FormField>
        <FormField label="Reason" htmlFor="publish-reason" hint="At least 10 characters. Kept in the audit log.">
          <textarea id="publish-reason" className="field min-h-20" value={reason} onChange={(e) => setReason(e.target.value)} />
        </FormField>
        <FormError message={error} />
        <Button variant="gold" icon="check" busy={busy === "publish"} busyLabel="Publishing" disabled={!valid || busy !== null} onClick={() => void publish()}>
          {approved || when === "date" ? "Schedule" : "Publish now"}
          {fallback ? " (fallback)" : ""}
        </Button>
        <div className="border-t border-slate-100 pt-4">
          <FormField label="Or send it back to draft, saying why" htmlFor="reject-reason" hint="At least 10 characters. The administrator sees it.">
            <textarea id="reject-reason" className="field min-h-16" value={back} onChange={(e) => setBack(e.target.value)} />
          </FormField>
          <Button className="mt-2" variant="secondary" busy={busy === "reject"} busyLabel="Sending back" disabled={back.trim().length < 10 || busy !== null} onClick={() => void reject()}>
            Send back to draft
          </Button>
        </div>
      </div>
    </Section>
  );
}

/** The whole review of one version, for the admin's page and the Director's. */
export function VersionReview({ role, me, code, version, base }: { role: Reviewer; me: string; code: string; version: string; base: string }) {
  const navigate = useNavigate();
  const [history, setHistory] = useState<History | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [report, setReport] = useState<ChangeReport | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    templatesCall<History>(role, `/api/templates/${encodeURIComponent(code)}/versions`, { signal: controller.signal })
      .then((data) => {
        setHistory(data);
        setError("");
      })
      .catch((loadError) => {
        if (!controller.signal.aborted) setError(plainError(loadError, "The form could not be loaded."));
      });
    return () => controller.abort();
  }, [role, code, reload]);

  const row = history?.versions.find((v) => v.version === version) ?? null;
  const back = `${base}/${encodeURIComponent(code)}`;
  const done = () => navigate(back);

  if (error) return <ErrorNotice message={error} onRetry={() => setReload((n) => n + 1)} />;
  if (!history) {
    return (
      <Card className="p-4">
        <SkeletonRows rows={5} />
      </Card>
    );
  }
  if (!row) return <ErrorNotice message="That version was not found." />;
  const right = approvalRight(row, history, { role, id: me });

  return (
    <div className="max-w-4xl space-y-4">
      <div className="space-y-1">
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <StatusBadge status={statusWords(row)} tone={row.scheduled ? "info" : STATUS_TONE[row.status]} />
          <span className="text-slate-600">
            {row.psu_revision ?? "No revision in the header"}
            {row.psu_revision_date ? ` of ${formatDate(row.psu_revision_date)}` : ""}
          </span>
        </p>
        <p className="max-w-[65ch] break-words text-[15px] text-slate-900">{row.change_summary}</p>
        <Link to={back} className="inline-flex min-h-11 items-center text-sm font-semibold text-psu-700 underline-offset-2 hover:underline">
          Every version of {code}
        </Link>
      </div>
      <ChangesSection role={role} code={code} version={version} onReport={setReport} />
      <PreviewSection role={role} code={code} version={version} hasFile={row.has_file} />
      {row.status === "draft" && role === "admin" && <SubmitSection code={code} row={row} report={report} onDone={done} />}
      {row.status === "pending_approval" &&
        (right.can ? (
          <DecisionSection role={role} code={code} row={row} fallback={right.fallback} onDone={done} />
        ) : (
          <Callout icon="info" tone="neutral">
            {right.why}
          </Callout>
        ))}
    </div>
  );
}

export default function AdminVersionReview() {
  const { code = "", version = "" } = useParams();
  const admin = useAccount("admin");
  return (
    <AdminLayout title={`${code} v${version}`}>
      <VersionReview role="admin" me={admin?.admin_id ?? ""} code={code} version={version} base="/admin/templates" />
    </AdminLayout>
  );
}
