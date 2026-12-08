import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Meter } from "../../../components/display";
import { Card, EmptyState, ErrorNotice, FilterChips, SkeletonRows, StatusBadge } from "../../../components/ui";
import AdminLayout from "../../../layouts/AdminLayout";
import { formatDate } from "../../../lib/format";
import { plainError, templatesCall, type LibraryRow, type Reviewer } from "./api";

/*
|--------------------------------------------------------------------------
| FORM TEMPLATES: THE LIBRARY (Plan A, Task 9; design A §10)
|--------------------------------------------------------------------------
|
| Every official form: the version in force (its PSU revision and date),
| what waits (drafts, versions waiting for approval) and how many of the
| faculty told about the version in force have read it. A row opens the
| form's version timeline. The OJT Director's Form approvals page shows the
| same list under what waits for them (LibraryList).
|
*/

type Filter = "all" | "waiting" | "none";

/** "Read by n of m": the server counts only those told (T9 N4); the clamp keeps n within m and the meter within 1 regardless. */
const readOf = (row: LibraryRow) => Math.min(row.acknowledged, row.told);

/** The list itself, for the admin's page and the Director's. `base` is where a form's timeline lives. */
export function LibraryList({
  role,
  base,
  prefetched,
}: {
  role: Reviewer;
  base: string;
  prefetched?: { rows: LibraryRow[] | null; error: string; onRetry: () => void };
}) {
  const [fetchedRows, setFetchedRows] = useState<LibraryRow[] | null>(null);
  const [fetchedError, setFetchedError] = useState("");
  const [reload, setReload] = useState(0);
  const [filter, setFilter] = useState<Filter>("all");

  const isPrefetched = Boolean(prefetched);
  useEffect(() => {
    if (isPrefetched) return;
    const controller = new AbortController();
    templatesCall<{ templates: LibraryRow[] }>(role, "/api/templates", { signal: controller.signal })
      .then((data) => {
        setFetchedRows(data.templates);
        setFetchedError("");
      })
      .catch((loadError) => {
        if (!controller.signal.aborted) setFetchedError(plainError(loadError, "The forms could not be loaded."));
      });
    return () => controller.abort();
  }, [role, reload, isPrefetched]);

  const rows = prefetched ? prefetched.rows : fetchedRows;
  const error = prefetched ? prefetched.error : fetchedError;
  const retry = prefetched ? prefetched.onRetry : () => setReload((n) => n + 1);

  const shown = useMemo(
    () =>
      (rows ?? []).filter((row) =>
        filter === "waiting" ? row.drafts + row.pending > 0 : filter === "none" ? row.published === null : true
      ),
    [rows, filter]
  );

  if (error) return <ErrorNotice message={error} onRetry={retry} />;
  if (!rows) {
    return (
      <Card className="p-4">
        <SkeletonRows rows={6} />
      </Card>
    );
  }

  const waiting = rows.filter((row) => row.drafts + row.pending > 0).length;
  const none = rows.filter((row) => row.published === null).length;

  return (
    <div className="space-y-4">
      <FilterChips
        label="Which forms"
        value={filter}
        onChange={setFilter}
        options={[
          { value: "all", label: "All", count: rows.length },
          { value: "waiting", label: "With a new version", count: waiting },
          { value: "none", label: "None in force", count: none },
        ]}
      />
      <Card className="overflow-hidden">
        {shown.length === 0 ? (
          <EmptyState icon="document" title="No form here" description="Choose All to see every form." />
        ) : (
          <ul className="divide-y divide-slate-100" aria-label="Forms">
            {shown.map((row) => (
              <li key={row.code}>
                <Link
                  to={`${base}/${encodeURIComponent(row.code)}`}
                  className="grid gap-x-6 gap-y-2 px-4 py-3.5 hover:bg-slate-50 focus-visible:bg-slate-50 md:grid-cols-[minmax(0,1fr)_13rem_11rem]"
                >
                  <span className="min-w-0">
                    <span className="block font-semibold text-(--role-ink)">{row.code}</span>
                    <span className="block text-sm text-slate-600">{row.title}</span>
                  </span>
                  <span className="text-sm text-slate-700">
                    {row.published ? (
                      <>
                        <span className="font-medium">v{row.published.version}</span>
                        {row.published.psu_revision ? `, ${row.published.psu_revision}` : ""}
                        {row.published.psu_revision_date ? ` of ${formatDate(row.published.psu_revision_date)}` : ""}
                      </>
                    ) : (
                      <span className="text-slate-600">None in force yet</span>
                    )}
                    {row.drafts + row.pending > 0 && (
                      <span className="mt-1 flex flex-wrap gap-1.5">
                        {row.pending > 0 && <StatusBadge status={row.pending === 1 ? "1 waiting for approval" : `${row.pending} waiting for approval`} tone="waiting" />}
                        {row.drafts > 0 && <StatusBadge status={row.drafts === 1 ? "1 draft" : `${row.drafts} drafts`} tone="neutral" />}
                      </span>
                    )}
                  </span>
                  <span className="text-sm text-slate-700">
                    {row.published && row.told > 0 ? (
                      <>
                        <span>
                          Read by {readOf(row)} of {row.told}
                        </span>
                        <Meter
                          className="mt-1.5"
                          value={readOf(row) / row.told}
                          tone={readOf(row) === row.told ? "success" : "brand"}
                          label={`${row.code}: read by ${readOf(row)} of ${row.told} faculty`}
                        />
                      </>
                    ) : (
                      <span className="text-slate-600">{row.published ? "Nobody to tell" : "—"}</span>
                    )}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

export default function AdminTemplateLibrary() {
  return (
    <AdminLayout title="Form templates">
      <div className="max-w-5xl space-y-4">
        <p className="max-w-[65ch] text-sm text-slate-600">
          The official OJT forms the app fills. Upload a new version of a form here; the OJT Director approves it before anyone uses it.
        </p>
        <LibraryList role="admin" base="/admin/templates" />
      </div>
    </AdminLayout>
  );
}
