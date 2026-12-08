import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Callout } from "../../../components/display";
import { Button, Card, EmptyState, ErrorNotice, FormError, FormField, Modal, SkeletonRows, StatusBadge } from "../../../components/ui";
import AdminLayout from "../../../layouts/AdminLayout";
import { formatDate } from "../../../lib/format";
import { toast } from "../../../lib/toast";
import { Section } from "./DiffView";
import { manilaDateTime, plainError, STATUS_TONE, STATUS_WORDS, templatesCall, versionPath, type Status, type Version } from "./api";

/*
|--------------------------------------------------------------------------
| FORM BACKUPS (Plan A, Task 9; design A §7)
|--------------------------------------------------------------------------
|
| The encrypted copy of every form version (made at upload, checked each
| night), searched by form and version, and what the next purge would
| remove or keep (GET /api/templates/purge-preview, a dry run). A version
| can be restored from its copy as a new draft (same bytes), and a version
| whose file was deleted can be brought back as archived. Its preview needs
| the file, so a deleted one says "Restore to preview".
|
| Not the database backups: those are on Backups (pages/admin/Backups.tsx).
|
*/

type Copy = {
  id: number;
  version_id: number;
  code: string;
  title: string;
  version: string;
  status: Status;
  psu_revision: string | null;
  created_at: string;
  checked_at: string | null;
  check_ok: boolean | null;
  check_reason: string | null;
  current: boolean;
  purge_after: string | null;
  purged_at: string | null;
};

type PurgeRow = { id: number; code: string; title: string; version: string; purge_after: string | null };
type PurgePreview = { backup_configured: boolean; would_remove: PurgeRow[]; kept: (PurgeRow & { reason: string })[] };

const KEPT_WHY: Record<string, string> = {
  legal_hold: "the form is under a legal hold",
  in_use: "forms still being filled use it",
  not_configured: "no backup store is set up",
  no_backup: "it has no backup copy yet",
  missing: "its backup copy is missing",
  not_a_backup: "its backup copy cannot be read",
  key_unknown: "its backup copy is under a key the server no longer has",
  decrypt_failed: "its backup copy cannot be opened",
  sha_mismatch: "its backup copy is not the same file",
  not_docx: "its backup copy is not a Word file",
  other_store: "its backup copy is in another store",
  changed: "it changed while being checked",
  error: "it could not be checked",
};

const checkWords = (copy: Copy) =>
  copy.check_ok === null ? "Not checked yet" : copy.check_ok ? `Checked ${manilaDateTime(copy.checked_at)}` : `Failed its check (${KEPT_WHY[copy.check_reason ?? ""] ?? "unreadable"})`;

function NextPurge({ reload }: { reload: number }) {
  const [data, setData] = useState<PurgePreview | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    templatesCall<PurgePreview>("admin", "/api/templates/purge-preview", { signal: controller.signal })
      .then((loaded) => {
        setData(loaded);
        setError("");
      })
      .catch((loadError) => {
        if (!controller.signal.aborted) setError(plainError(loadError, "The next purge could not be worked out."));
      });
    return () => controller.abort();
  }, [reload]);

  return (
    <Section title="What the next purge would remove">
      {error ? (
        <ErrorNotice message={error} />
      ) : !data ? (
        <SkeletonRows rows={2} />
      ) : (
        <div className="space-y-3 text-sm">
          <p className="text-slate-600">The purge runs each night at 2:30 AM. It deletes an archived version's file only after its backup copy reads back intact; the copy stays.</p>
          {!data.backup_configured && (
            <Callout icon="alert" tone="warning">
              No backup store is set up on this server, so the purge keeps every file.
            </Callout>
          )}
          {data.would_remove.length === 0 && data.kept.length === 0 ? (
            <p className="text-slate-800">Nothing is due tonight.</p>
          ) : (
            <>
              {data.would_remove.length > 0 && (
                <ul className="space-y-1" aria-label="Would be removed">
                  {data.would_remove.map((row) => (
                    <li key={row.id} className="text-slate-900">
                      {row.code} v{row.version}: the file goes (due {formatDate(row.purge_after)})
                    </li>
                  ))}
                </ul>
              )}
              {data.kept.length > 0 && (
                <ul className="space-y-1" aria-label="Would be kept">
                  {data.kept.map((row) => (
                    <li key={row.id} className="text-slate-700">
                      {row.code} v{row.version}: kept, {KEPT_WHY[row.reason] ?? "it could not be checked"}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      )}
    </Section>
  );
}

type Restore = { copy: Copy; as: "draft" | "archived" };

function RestoreDialog({ restore, onClose, onDone }: { restore: Restore; onClose: () => void; onDone: () => void }) {
  const { copy, as } = restore;
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const label = as === "draft" ? "Restore as a draft" : "Restore as archived";

  const send = async () => {
    setBusy(true);
    setError("");
    try {
      const answer = await templatesCall<{ version: Version }>("admin", `${versionPath(copy.code, copy.version)}/restore`, { method: "POST", body: { as, reason: reason.trim() } });
      toast.success(as === "draft" ? `Restored as draft v${answer.version.version} of ${copy.code}.` : `${copy.code} v${copy.version} is restored as archived.`);
      onDone();
    } catch (restoreError) {
      setError(plainError(restoreError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      locked={busy}
      title={`${as === "draft" ? "Restore" : "Bring back"} ${copy.code} v${copy.version} as ${as === "draft" ? "a draft" : "archived"}?`}
      description={
        as === "draft"
          ? "A new draft is made from the backup copy, byte for byte. It goes through approval like any upload."
          : "The file is put back on the server under its own name and kept for another retention period."
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button busy={busy} busyLabel="Restoring" disabled={reason.trim().length < 10} onClick={() => void send()}>
            {label}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <FormField label="Reason" htmlFor="restore-reason" hint="At least 10 characters. Kept in the audit log.">
          <textarea id="restore-reason" className="field min-h-20" value={reason} onChange={(e) => setReason(e.target.value)} />
        </FormField>
        <FormError message={error} />
      </div>
    </Modal>
  );
}

export default function AdminFormBackups() {
  const [code, setCode] = useState("");
  const [version, setVersion] = useState("");
  const [query, setQuery] = useState({ code: "", version: "" });
  const [copies, setCopies] = useState<Copy[] | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [restore, setRestore] = useState<Restore | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams();
    if (query.code) params.set("code", query.code);
    if (query.version) params.set("version", query.version);
    templatesCall<{ backups: Copy[] }>("admin", `/api/templates/backups${params.toString() ? `?${params.toString()}` : ""}`, { signal: controller.signal })
      .then((data) => {
        setCopies(data.backups);
        setError("");
      })
      .catch((loadError) => {
        if (!controller.signal.aborted) setError(plainError(loadError, "The backups could not be loaded."));
      });
    return () => controller.abort();
  }, [query, reload]);

  /** One entry per version: its newest copy first, then how many copies it has. */
  const versions = useMemo(() => {
    const byVersion = new Map<number, Copy[]>();
    for (const copy of copies ?? []) byVersion.set(copy.version_id, [...(byVersion.get(copy.version_id) ?? []), copy]);
    return [...byVersion.values()].map((all) => ({ copy: all.find((c) => c.current) ?? all[0], count: all.length }));
  }, [copies]);

  return (
    <AdminLayout title="Form backups">
      <div className="max-w-4xl space-y-4">
        <p className="max-w-[65ch] text-sm text-slate-600">
          The encrypted copy of every version of the official forms. The database backups are on <Link to="/admin/backups" className="font-semibold text-psu-700 underline-offset-2 hover:underline">Backups</Link>.
        </p>
        <NextPurge reload={reload} />
        <Card>
          <form
            className="flex flex-wrap items-end gap-3 p-4"
            onSubmit={(event) => {
              event.preventDefault();
              setCopies(null);
              setQuery({ code: code.trim(), version: version.trim() });
            }}
          >
            <FormField label="Form code" htmlFor="backup-code" className="min-w-48 flex-1">
              <input id="backup-code" className="field" placeholder="FM-AA-INT-19" value={code} onChange={(e) => setCode(e.target.value)} />
            </FormField>
            <FormField label="Version" htmlFor="backup-version" optional className="w-32">
              <input id="backup-version" className="field" placeholder="1.0" value={version} onChange={(e) => setVersion(e.target.value)} />
            </FormField>
            <Button type="submit" icon="search">
              Search
            </Button>
          </form>
        </Card>
        {error ? (
          <ErrorNotice message={error} onRetry={() => setReload((n) => n + 1)} />
        ) : copies === null ? (
          <Card className="p-4">
            <SkeletonRows rows={4} />
          </Card>
        ) : versions.length === 0 ? (
          <Card>
            <EmptyState icon="layers" title="No backup copy found" description={query.code ? "Check the form code, or clear the search." : "Copies are made when a version is uploaded and each night."} />
          </Card>
        ) : (
          <Card className="overflow-hidden">
            <ul className="divide-y divide-slate-100" aria-label="Backed-up versions">
              {versions.map(({ copy, count }) => {
                const name = `${copy.code} v${copy.version}`;
                return (
                  <li key={copy.version_id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3.5">
                    <div className="min-w-0 flex-1 basis-64">
                      <p className="flex flex-wrap items-center gap-2 font-semibold text-slate-900">
                        {name}
                        <StatusBadge status={STATUS_WORDS[copy.status]} tone={STATUS_TONE[copy.status]} />
                      </p>
                      <p className="text-sm text-slate-600">{copy.title}</p>
                      <p className="mt-0.5 text-sm text-slate-700">
                        {count === 1 ? "1 copy" : `${count} copies`}, the newest made {manilaDateTime(copy.created_at)}. {checkWords(copy)}.
                      </p>
                      {copy.status === "archived" && copy.purge_after && <p className="text-sm text-slate-600">Scheduled for deletion on {formatDate(copy.purge_after)}.</p>}
                      {copy.status === "purged" && <p className="text-sm text-slate-700">Its file was deleted from the server. Restore to preview.</p>}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {copy.status === "archived" && (
                        <Link
                          to={`/admin/templates/${encodeURIComponent(copy.code)}/v/${encodeURIComponent(copy.version)}`}
                          className="btn-line inline-flex h-9 items-center rounded-lg border border-slate-300 bg-white px-3 text-[13px] font-semibold text-slate-700 hover:bg-slate-50"
                          aria-label={`Preview ${name}`}
                        >
                          Preview
                        </Link>
                      )}
                      {(copy.status === "archived" || copy.status === "purged") && (
                        <Button size="sm" variant="outline" onClick={() => setRestore({ copy, as: "draft" })} aria-label={`Restore as a draft: ${name}`}>
                          Restore as a draft
                        </Button>
                      )}
                      {copy.status === "purged" && (
                        <Button size="sm" variant="secondary" onClick={() => setRestore({ copy, as: "archived" })} aria-label={`Bring back as archived: ${name}`}>
                          Bring back as archived
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </Card>
        )}
      </div>
      {restore && (
        <RestoreDialog
          restore={restore}
          onClose={() => setRestore(null)}
          onDone={() => {
            setRestore(null);
            setReload((n) => n + 1);
          }}
        />
      )}
    </AdminLayout>
  );
}
