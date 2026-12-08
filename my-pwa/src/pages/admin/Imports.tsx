import { useEffect, useState } from "react";
import { Card, ErrorNotice, SkeletonRows, StatusBadge } from "../../components/ui";
import AdminLayout from "../../layouts/AdminLayout";
import { API_URL, withAdminAuth } from "../../lib/api";
import { errorText } from "../../lib/toast";
import { adminRequest } from "./request";

/*
|--------------------------------------------------------------------------
| BULK IMPORT WITH DRY RUN & UNDO (Plan D Task 8)
|--------------------------------------------------------------------------
|
| Upload a CSV or Excel (.xlsx) file (<= 5 MB, <= 5,000 rows) for students,
| supervisors, companies, or deployments. Always runs a dry run first so
| row errors can be inspected, then commits on the background queue, with
| one-click undo (refused if any created record has dependent activity).
|
*/

type ImportKind = "students" | "supervisors" | "companies" | "deployments";

type ImportError = { row: number; field: string; message: string };
type BlockingRow = { row: number; entityKind: string; entityId: string; reason: string };

type BatchRow = {
  id: string;
  kind: ImportKind;
  file_name: string;
  status: string;
  rows_total: number;
  rows_ok: number;
  rows_failed: number;
  created_by_role: string;
  created_by_id: string;
  created_at: string;
  committed_at: string | null;
  undone_at: string | null;
  error_summary: string | null;
};

type DryRunResult = {
  batchId: string;
  kind: ImportKind;
  status: string;
  rowsTotal: number;
  rowsOk: number;
  rowsFailed: number;
  errors: ImportError[];
  replayed: boolean;
};

function statusTone(status: string): "good" | "neutral" | "bad" {
  if (status === "committed") return "good";
  if (status === "failed") return "bad";
  return "neutral";
}

export default function AdminImports() {
  const [kind, setKind] = useState<ImportKind>("students");
  const [file, setFile] = useState<File | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState("");
  const [dryRun, setDryRun] = useState<DryRunResult | null>(null);
  const [blockingRows, setBlockingRows] = useState<BlockingRow[]>([]);
  const [actionNotice, setActionNotice] = useState("");
  const [batches, setBatches] = useState<BatchRow[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    adminRequest<{ batches: BatchRow[] }>("/api/imports", { signal: controller.signal })
      .then((data) => {
        setBatches(data.batches);
        setLoadError("");
      })
      .catch((err) => {
        if (!controller.signal.aborted) setLoadError(errorText(err, "Could not load import batches."));
      });
    return () => controller.abort();
  }, [reload]);

  async function runDryRun(event: React.FormEvent) {
    event.preventDefault();
    if (!file) {
      setFormError("Choose a CSV or Excel (.xlsx) file first.");
      return;
    }
    setBusy(true);
    setFormError("");
    setActionNotice("");
    setBlockingRows([]);
    try {
      const form = new FormData();
      form.append("kind", kind);
      form.append("file", file);
      if (idempotencyKey.trim()) form.append("idempotencyKey", idempotencyKey.trim());
      const res = await fetch(`${API_URL}/api/imports`, withAdminAuth({ method: "POST", body: form }));
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFormError(typeof body?.message === "string" ? body.message : "Dry run failed.");
        return;
      }
      setDryRun(body as DryRunResult);
      setReload((n) => n + 1);
    } catch {
      setFormError("Could not reach the server.");
    } finally {
      setBusy(false);
    }
  }

  async function commitBatch(batchId: string) {
    setBusy(true);
    setFormError("");
    setActionNotice("");
    setBlockingRows([]);
    try {
      const res = await adminRequest<{ status: string }>(`/api/imports/${batchId}/commit`, { method: "POST" });
      let status = res.status;
      for (let i = 0; i < 30 && status === "committing"; i++) {
        await new Promise((r) => setTimeout(r, 500));
        const polled = await adminRequest<{ batch: BatchRow }>(`/api/imports/${batchId}`);
        status = polled.batch.status;
      }
      setActionNotice(status === "committed" ? "Import committed." : `Batch status: ${status}.`);
      setDryRun((prev) => (prev && prev.batchId === batchId ? { ...prev, status } : prev));
      setReload((n) => n + 1);
    } catch (err) {
      setFormError(errorText(err, "Could not commit this batch."));
    } finally {
      setBusy(false);
    }
  }

  async function undoBatch(batchId: string) {
    setBusy(true);
    setFormError("");
    setActionNotice("");
    setBlockingRows([]);
    try {
      const res = await fetch(
        `${API_URL}/api/imports/${batchId}/undo`,
        withAdminAuth({ method: "POST", headers: { "Content-Type": "application/json" } })
      );
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFormError(typeof body?.message === "string" ? body.message : "Undo was refused.");
        if (Array.isArray(body?.blockingRows)) setBlockingRows(body.blockingRows);
        return;
      }
      setActionNotice(`Import undone (${body.undoneRows ?? 0} rows restored).`);
      setDryRun((prev) => (prev && prev.batchId === batchId ? { ...prev, status: "undone" } : prev));
      setReload((n) => n + 1);
    } catch {
      setFormError("Could not reach the server.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <AdminLayout title="Bulk import">
      <div className="max-w-4xl space-y-4">
        <Card className="p-4 sm:p-5">
          <h2 className="text-[16px] font-bold text-slate-900">Upload CSV or Excel</h2>
          <p className="mt-1 text-sm text-slate-600">
            Up to 5 MB and 5,000 rows. Every upload runs a dry run first; nothing is saved until you commit.
          </p>

          <form onSubmit={runDryRun} className="mt-4 space-y-3">
            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label htmlFor="import-kind" className="block text-sm font-medium text-slate-800">
                  Records to import
                </label>
                <select
                  id="import-kind"
                  value={kind}
                  onChange={(e) => setKind(e.target.value as ImportKind)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                >
                  <option value="students">Students</option>
                  <option value="supervisors">Supervisors</option>
                  <option value="companies">Companies</option>
                  <option value="deployments">Deployments</option>
                </select>
              </div>
              <div>
                <label htmlFor="import-file" className="block text-sm font-medium text-slate-800">
                  CSV or .xlsx file
                </label>
                <input
                  id="import-file"
                  type="file"
                  accept=".csv,.xlsx"
                  onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                  className="mt-1 block w-full text-sm text-slate-700"
                />
              </div>
              <div>
                <label htmlFor="import-idem" className="block text-sm font-medium text-slate-800">
                  Idempotency key (optional)
                </label>
                <input
                  id="import-idem"
                  type="text"
                  value={idempotencyKey}
                  onChange={(e) => setIdempotencyKey(e.target.value)}
                  placeholder="Auto-generated if blank"
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900"
                />
              </div>
            </div>

            {formError && (
              <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
                {formError}
              </p>
            )}
            {actionNotice && (
              <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
                {actionNotice}
              </p>
            )}

            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-[#0A2540] px-4 py-2 text-sm font-medium text-white hover:bg-[#103457] disabled:opacity-60"
            >
              {busy ? "Working…" : "Run dry run"}
            </button>
          </form>

          {dryRun && (
            <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-sm font-semibold text-slate-900">
                    Dry run: {dryRun.rowsOk} valid, {dryRun.rowsFailed} failed (of {dryRun.rowsTotal})
                    {dryRun.replayed ? " · replayed" : ""}
                  </p>
                  <p className="font-mono text-xs text-slate-500">{dryRun.batchId}</p>
                </div>
                <div className="flex gap-2">
                  {dryRun.status === "dry_run" && dryRun.rowsOk > 0 && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void commitBatch(dryRun.batchId)}
                      className="rounded-lg bg-[#0A2540] px-3.5 py-1.5 text-sm font-medium text-white hover:bg-[#103457] disabled:opacity-60"
                    >
                      Commit {dryRun.rowsOk} rows
                    </button>
                  )}
                  {dryRun.status === "committed" && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void undoBatch(dryRun.batchId)}
                      className="rounded-lg border border-red-300 bg-white px-3.5 py-1.5 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-60"
                    >
                      Undo batch
                    </button>
                  )}
                </div>
              </div>

              {dryRun.errors.length > 0 && (
                <ul className="mt-3 max-h-48 space-y-1 overflow-y-auto border-t border-slate-200 pt-2 text-xs text-red-700">
                  {dryRun.errors.slice(0, 50).map((err, idx) => (
                    <li key={idx}>
                      Row {err.row} ({err.field || "row"}): {err.message}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {blockingRows.length > 0 && (
            <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800">
              <p className="font-semibold">Blocking rows preventing undo:</p>
              <ul className="mt-1 list-disc pl-5">
                {blockingRows.map((b, i) => (
                  <li key={i}>
                    Row {b.row} ({b.entityKind} {b.entityId}): {b.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Card>

        <Card className="p-4 sm:p-5">
          <h2 className="text-[16px] font-bold text-slate-900">Recent import batches</h2>
          {loadError ? (
            <div className="mt-3">
              <ErrorNotice message={loadError} onRetry={() => setReload((n) => n + 1)} />
            </div>
          ) : batches === null ? (
            <div className="mt-3"><SkeletonRows rows={3} /></div>
          ) : batches.length === 0 ? (
            <p className="mt-3 text-sm text-slate-600">No import batches yet.</p>
          ) : (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[560px] text-left text-sm">
                <thead className="border-b border-slate-200 text-xs uppercase text-slate-500">
                  <tr>
                    <th scope="col" className="py-2 pr-3 font-medium">File &amp; kind</th>
                    <th scope="col" className="py-2 pr-3 font-medium">Status</th>
                    <th scope="col" className="py-2 pr-3 text-right font-medium">OK / Failed</th>
                    <th scope="col" className="py-2 font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {batches.map((b) => (
                    <tr key={b.id}>
                      <td className="py-2.5 pr-3">
                        <p className="font-medium text-slate-900">{b.file_name || b.kind}</p>
                        <p className="text-xs text-slate-500">{b.kind}</p>
                      </td>
                      <td className="py-2.5 pr-3">
                        <StatusBadge status={b.status} tone={statusTone(b.status)} />
                      </td>
                      <td className="py-2.5 pr-3 text-right tabular-nums text-slate-700">
                        {b.rows_ok} / {b.rows_failed}
                      </td>
                      <td className="py-2.5">
                        {b.status === "dry_run" && b.rows_ok > 0 && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void commitBatch(b.id)}
                            className="rounded-md bg-[#0A2540] px-2.5 py-1 text-xs font-medium text-white hover:bg-[#103457]"
                          >
                            Commit
                          </button>
                        )}
                        {b.status === "committed" && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void undoBatch(b.id)}
                            className="rounded-md border border-red-300 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50"
                          >
                            Undo
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </AdminLayout>
  );
}
