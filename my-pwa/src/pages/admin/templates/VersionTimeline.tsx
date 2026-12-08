import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Callout } from "../../../components/display";
import { Button, Card, ErrorNotice, FormError, FormField, Modal, SkeletonRows, StatusBadge } from "../../../components/ui";
import AdminLayout from "../../../layouts/AdminLayout";
import { formatDate } from "../../../lib/format";
import { useAccount } from "../../../lib/session";
import { toast } from "../../../lib/toast";
import {
  approvalRight,
  downloadVersion,
  manilaDateTime,
  PINNING_NOTE,
  plainError,
  rollbackWords,
  STATUS_TONE,
  statusWords,
  templatesCall,
  versionPath,
  allMapped,
  mappingsOf,
  type Acknowledgements,
  type ChangeReport,
  type History,
  type MappingChoice,
  type Reviewer,
  type Version,
} from "./api";
import { MappingFields } from "./DiffView";

/*
|--------------------------------------------------------------------------
| ONE FORM'S VERSIONS, NEWEST FIRST (Plan A, Task 9; design A §6, §10)
|--------------------------------------------------------------------------
|
| Each version with its state and its steps: uploaded, sent, approved (by the
| Director, or flagged as the administrator's fallback), in force, archived,
| when its file is deleted (or kept under a legal hold). A schedule shows as
| the versions list gives it (T6 M8): scheduled, failed (with why and when),
| or cleared. A version waiting opens its review; the version in force shows
| who has read it; an archived one can be put back in force (typed
| "ROLLBACK <code> v<version>" and a reason) by whoever may approve it.
|
| The administrator uploads from here. While no Director account is active,
| the page says the fallback is open (D-03); the uploader is never offered
| the decision on what they made.
|
*/

function Readers({ role, code, version }: { role: Reviewer; code: string; version: string }) {
  const [data, setData] = useState<Acknowledgements | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    templatesCall<Acknowledgements>(role, `${versionPath(code, version)}/acknowledgements`, { signal: controller.signal })
      .then(setData)
      .catch((loadError) => {
        if (!controller.signal.aborted) setError(plainError(loadError, "Who has read it could not be loaded."));
      });
    return () => controller.abort();
  }, [role, code, version]);

  if (error) return <p className="text-sm text-red-700">{error}</p>;
  if (!data) return <SkeletonRows rows={2} />;
  if (data.told === 0 && data.done.length === 0) return <p className="text-sm text-slate-600">Nobody was to be told about this version.</p>;
  return (
    <div className="space-y-2 text-sm">
      <p className="text-slate-800">
        Read by {Math.min(data.acknowledged, data.told)} of {data.told}.
      </p>
      {data.waiting.length > 0 && (
        <div>
          <p className="font-medium text-slate-700">Not read yet</p>
          <ul className="mt-1 space-y-0.5 text-slate-700">
            {data.waiting.map((person) => (
              <li key={person.account_id}>
                {person.name ?? person.account_id}
                {person.reminders > 0 ? `, reminded ${person.reminders === 1 ? "once" : `${person.reminders} times`}` : ""}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * Puts an archived version back in force, with the typed words and a reason. When the version in
 * force has fields that forms being filled use and the target lacks, each needs a mapping first
 * (T9 M2): the target's change report against the version in force names them, the same check the
 * rollback makes.
 */
function RollbackDialog({ role, code, row, onClose, onDone }: { role: Reviewer; code: string; row: Version; onClose: () => void; onDone: () => void }) {
  const words = rollbackWords(code, row.version);
  const [typed, setTyped] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState<string[] | null>(null);
  const [checkError, setCheckError] = useState("");
  const [recheck, setRecheck] = useState(0);
  const [choices, setChoices] = useState<MappingChoice>({});
  const names = (row.field_schema ?? []).map((f) => f.name);

  useEffect(() => {
    const controller = new AbortController();
    templatesCall<ChangeReport>(role, `${versionPath(code, row.version)}/diff`, { signal: controller.signal })
      .then((report) => {
        setBlocked(report.publishBlock.blocked ? report.publishBlock.fields : []);
        setCheckError("");
      })
      .catch((loadError) => {
        if (!controller.signal.aborted) setCheckError(plainError(loadError, "Whether any field needs carrying over could not be checked."));
      });
    return () => controller.abort();
  }, [role, code, row.version, recheck]);

  const fields = blocked ?? [];
  const valid = blocked !== null && typed === words && reason.trim().length >= 10 && allMapped(fields, choices);

  const send = async () => {
    setBusy(true);
    setError("");
    try {
      await templatesCall(role, `${versionPath(code, row.version)}/rollback`, {
        method: "POST",
        body: { confirm_text: typed, reason: reason.trim(), ...(fields.length ? { mappings: mappingsOf(fields, choices) } : {}) },
      });
      toast.success(`${code} v${row.version} is in force again.`);
      onDone();
    } catch (sendError) {
      const failure = sendError as { code?: string };
      // Someone opened a row on a dropped field meanwhile: ask again for what the server now needs.
      if (failure?.code === "FIELDS_IN_USE") setRecheck((n) => n + 1);
      setError(plainError(sendError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      locked={busy}
      title={`Put ${code} v${row.version} back in force?`}
      description="The version in force now is archived, and everyone who uses the form is told again."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="gold" busy={busy} disabled={!valid} onClick={() => void send()}>
            Roll back
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {checkError ? (
          <p className="text-sm text-red-700">{checkError}</p>
        ) : blocked === null ? (
          <SkeletonRows rows={1} />
        ) : (
          fields.length > 0 && (
            <>
              <p className="text-sm text-slate-700">
                Forms being filled now use {fields.map((f) => `{{${f}}}`).join(", ")}, which v{row.version} does not have. Choose what each becomes.
              </p>
              <MappingFields blocked={fields} names={names} choices={choices} onChange={setChoices} idPrefix="rollback-map" legend="Carry over the fields in use" />
            </>
          )
        )}
        <FormField label={`Type ${words} to confirm`} htmlFor="rollback-words">
          <input id="rollback-words" className="field font-mono" autoComplete="off" spellCheck={false} value={typed} onChange={(e) => setTyped(e.target.value)} />
        </FormField>
        <FormField label="Reason" htmlFor="rollback-reason" hint="At least 10 characters. Kept in the audit log.">
          <textarea id="rollback-reason" className="field min-h-20" value={reason} onChange={(e) => setReason(e.target.value)} />
        </FormField>
        <FormError message={error} />
      </div>
    </Modal>
  );
}

/** The steps a version went through, in plain words. */
function steps(row: Version): string[] {
  const out = [`Uploaded ${manilaDateTime(row.uploaded_at)}`];
  if (row.submitted_at) out.push(`Sent for approval ${manilaDateTime(row.submitted_at)}`);
  if (row.approved_at) {
    out.push(
      row.approval_fallback
        ? `Approved ${manilaDateTime(row.approved_at)} by an administrator, as the fallback (no OJT Director was active)`
        : `Approved ${manilaDateTime(row.approved_at)} by the OJT Director`
    );
  }
  if (row.published_at && row.status !== "pending_approval" && row.status !== "draft") out.push(`In force from ${manilaDateTime(row.published_at)}`);
  if (row.archived_at) out.push(`Archived ${manilaDateTime(row.archived_at)}`);
  if (row.status === "archived") {
    out.push(row.legal_hold ? "Kept: the form is under a legal hold" : row.purge_after ? `Scheduled for deletion on ${formatDate(row.purge_after)}` : "Kept");
  }
  if (row.purged_at) out.push(`File deleted ${manilaDateTime(row.purged_at)}; the backup is kept`);
  return out;
}

/** What the schedule says (T6 M8). */
function ScheduleLine({ row }: { row: Version }) {
  const schedule = row.schedule;
  if (!schedule?.state) return null;
  if (schedule.state === "scheduled") return <p className="text-sm text-slate-800">Goes into force on {manilaDateTime(schedule.effective_at)}.</p>;
  if (schedule.state === "failed") {
    return (
      <Callout icon="alert" tone="danger">
        It was due on {manilaDateTime(schedule.effective_at)} but could not go out ({manilaDateTime(schedule.failed_at)}): {schedule.reason ?? "no reason given"}. Give it a new date or send it back to draft.
      </Callout>
    );
  }
  return (
    <p className="text-sm text-slate-600">
      Its schedule had failed on {manilaDateTime(schedule.failed_at)} ({schedule.reason ?? "no reason given"}); that is cleared now.
    </p>
  );
}

/** One form's timeline, for the admin's page and the Director's. */
export function TemplateTimeline({ role, me, code, base }: { role: Reviewer; me: string; code: string; base: string }) {
  const [history, setHistory] = useState<History | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [readersOf, setReadersOf] = useState<string | null>(null);
  const [rollbackOf, setRollbackOf] = useState<Version | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    templatesCall<History>(role, `/api/templates/${encodeURIComponent(code)}/versions`, { signal: controller.signal })
      .then((data) => {
        setHistory(data);
        setError("");
      })
      .catch((loadError) => {
        if (!controller.signal.aborted) setError(plainError(loadError, "The versions could not be loaded."));
      });
    return () => controller.abort();
  }, [role, code, reload]);

  const download = async (row: Version) => {
    try {
      await downloadVersion(role, code, row.version);
    } catch (downloadError) {
      toast.error(plainError(downloadError, "The file could not be downloaded."));
    }
  };

  if (error) return <ErrorNotice message={error} onRetry={() => setReload((n) => n + 1)} />;
  if (!history) {
    return (
      <Card className="p-4">
        <SkeletonRows rows={5} />
      </Card>
    );
  }
  const inForce = history.versions.find((v) => v.status === "published") ?? null;

  return (
    <div className="max-w-4xl space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[15px] font-semibold text-slate-900">{history.template.title}</p>
          <p className="text-sm text-slate-600">{inForce ? `v${inForce.version} is in force.` : "No version is in force yet; the app prints its own layout."}</p>
        </div>
        {role === "admin" && (
          <Link to={`${base}/${encodeURIComponent(code)}/upload`} className="btn-solid inline-flex h-11 items-center gap-2 rounded-lg bg-psu-600 px-4 text-sm font-semibold text-white hover:bg-psu-700">
            Upload a new version
          </Link>
        )}
      </div>
      {role === "admin" && history.director_active === false && (
        <Callout icon="shield" tone="warning">
          No OJT Director account is active. Until there is one, an administrator who did not make a version may approve it as a fallback, and it is recorded as one.
        </Callout>
      )}
      <p className="max-w-[70ch] text-sm text-slate-600">{PINNING_NOTE}</p>

      <Card className="overflow-hidden">
        <ol className="divide-y divide-slate-100" aria-label={`Versions of ${code}, newest first`}>
          {history.versions.map((row) => {
            const right = approvalRight(row, history, { role, id: me });
            const open = readersOf === row.version;
            return (
              <li key={row.id} className="relative px-4 py-4 pl-10">
                <span
                  aria-hidden="true"
                  className={`absolute left-4 top-5 h-2.5 w-2.5 rounded-full ${row.status === "published" ? "bg-(--status-success-ink)" : row.status === "pending_approval" ? "bg-(--status-info-ink)" : "bg-slate-300"}`}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-[16px] font-bold text-slate-900">v{row.version}</h2>
                  <StatusBadge status={statusWords(row)} tone={row.scheduled ? "info" : STATUS_TONE[row.status]} />
                  {row.approval_fallback && <StatusBadge status="Fallback approval" tone="bad" />}
                  <span className="text-sm text-slate-600">
                    {row.psu_revision ?? "No revision in the header"}
                    {row.psu_revision_date ? ` of ${formatDate(row.psu_revision_date)}` : ""}
                  </span>
                </div>
                <p className="mt-1 max-w-[65ch] break-words text-[15px] text-slate-900">{row.change_summary}</p>
                <ul className="mt-1.5 space-y-0.5 text-sm text-slate-600">
                  {steps(row).map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ul>
                {row.approval_reason && <p className="mt-1 max-w-[65ch] break-words text-sm text-slate-700">Reason given: {row.approval_reason}</p>}
                <div className="mt-2">
                  <ScheduleLine row={row} />
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  {(row.status === "draft" || row.status === "pending_approval") && (
                    <Link
                      to={`${base}/${encodeURIComponent(code)}/v/${encodeURIComponent(row.version)}`}
                      className="btn-line inline-flex h-9 items-center gap-1.5 rounded-lg border-[1.5px] border-psu-600 bg-white px-3 text-[13px] font-semibold text-psu-700 hover:bg-psu-50"
                    >
                      Review v{row.version}
                    </Link>
                  )}
                  {row.has_file && (
                    <Button size="sm" variant="secondary" icon="download" onClick={() => void download(row)} aria-label={`Download ${code} v${row.version}`}>
                      Download
                    </Button>
                  )}
                  {row.status === "published" && (
                    <Button size="sm" variant="secondary" aria-expanded={open} onClick={() => setReadersOf(open ? null : row.version)}>
                      Who has read it
                    </Button>
                  )}
                  {row.status === "archived" && row.has_file && inForce && right.can && (
                    <Button size="sm" variant="secondary" icon="refresh" onClick={() => setRollbackOf(row)}>
                      Roll back to v{row.version}
                    </Button>
                  )}
                  {row.status === "purged" && role === "admin" && (
                    <Link to="/admin/form-backups" className="inline-flex min-h-9 items-center text-[13px] font-semibold text-psu-700 underline-offset-2 hover:underline">
                      Restore from its backup
                    </Link>
                  )}
                </div>
                {open && (
                  <div className="mt-3 rounded-lg bg-slate-50 px-3 py-2.5">
                    <Readers role={role} code={code} version={row.version} />
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      </Card>
      {rollbackOf && (
        <RollbackDialog
          role={role}
          code={code}
          row={rollbackOf}
          onClose={() => setRollbackOf(null)}
          onDone={() => {
            setRollbackOf(null);
            setReload((n) => n + 1);
          }}
        />
      )}
    </div>
  );
}

export default function AdminTemplateTimeline() {
  const { code = "" } = useParams();
  const admin = useAccount("admin");
  return (
    <AdminLayout title={code}>
      <TemplateTimeline role="admin" me={admin?.admin_id ?? ""} code={code} base="/admin/templates" />
    </AdminLayout>
  );
}
