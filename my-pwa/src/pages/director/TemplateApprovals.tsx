import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Card, EmptyState, ErrorNotice, SkeletonRows, StatusBadge } from "../../components/ui";
import DirectorLayout from "../../layouts/DirectorLayout";
import { useAccount } from "../../lib/session";
import { VersionReview } from "../admin/templates/DiffView";
import { LibraryList } from "../admin/templates/Library";
import { TemplateTimeline } from "../admin/templates/VersionTimeline";
import { manilaDateTime, plainError, statusWords, templatesCall, type History, type LibraryRow, type Version } from "../admin/templates/api";

/*
|--------------------------------------------------------------------------
| FORM APPROVALS: THE OJT DIRECTOR (Plan A, Task 9; design A §6, D-03)
|--------------------------------------------------------------------------
|
|   /director/templates                     what waits for the Director, then every form
|   /director/templates/:code               one form's versions (roll back from here)
|   /director/templates/:code/v/:version    one version: the change report first, then the
|                                           sample preview, then the typed confirmation
|                                           "PUBLISH <code> v<version>" and a reason
|
| The screens are the IT Administrator's (pages/admin/templates/), drawn in
| the Director's portal and acting as the Director.
|
*/

const BASE = "/director/templates";

function Waiting() {
  const [rows, setRows] = useState<Version[] | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      const library = await templatesCall<{ templates: LibraryRow[] }>("director", "/api/templates", { signal: controller.signal });
      const withPending = library.templates.filter((t) => t.pending > 0);
      const histories = await Promise.all(
        withPending.map((t) => templatesCall<History>("director", `/api/templates/${encodeURIComponent(t.code)}/versions`, { signal: controller.signal }))
      );
      return histories.flatMap((h) => h.versions.filter((v) => v.status === "pending_approval"));
    })()
      .then((found) => {
        setRows(found.sort((a, b) => (a.submitted_at ?? "").localeCompare(b.submitted_at ?? "")));
        setError("");
      })
      .catch((loadError) => {
        if (!controller.signal.aborted) setError(plainError(loadError, "What waits for you could not be loaded."));
      });
    return () => controller.abort();
  }, [reload]);

  if (error) return <ErrorNotice message={error} onRetry={() => setReload((n) => n + 1)} />;
  return (
    <Card className="overflow-hidden">
      <h2 className="border-b border-slate-100 px-4 py-3 text-[16px] font-bold text-slate-900">Waiting for you</h2>
      {!rows ? (
        <div className="p-4">
          <SkeletonRows rows={3} />
        </div>
      ) : rows.length === 0 ? (
        <EmptyState icon="check" title="Nothing waits for you" description="A new version of a form shows here when the IT Administrator sends it for approval." />
      ) : (
        <ul className="divide-y divide-slate-100" aria-label="Versions waiting for approval">
          {rows.map((row) => (
            <li key={row.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3.5">
              <div className="min-w-0 flex-1 basis-60">
                <p className="flex flex-wrap items-center gap-2 font-semibold text-(--role-ink)">
                  {row.code} v{row.version}
                  <StatusBadge status={statusWords(row)} tone={row.schedule?.state === "failed" ? "bad" : row.scheduled ? "info" : "waiting"} />
                </p>
                <p className="text-sm text-slate-600">{row.title}</p>
                <p className="mt-0.5 max-w-[65ch] break-words text-sm text-slate-800">{row.change_summary}</p>
                <p className="mt-0.5 text-xs text-slate-600">
                  Sent {manilaDateTime(row.submitted_at)}
                  {row.effective_at ? `; proposed start ${manilaDateTime(row.effective_at)}` : ""}
                </p>
                {row.schedule?.state === "failed" && <p className="mt-1 text-sm font-medium text-red-700">Its date passed but it could not go out: {row.schedule.reason}</p>}
              </div>
              <Link
                to={`${BASE}/${encodeURIComponent(row.code)}/v/${encodeURIComponent(row.version)}`}
                className="btn-solid inline-flex h-11 items-center rounded-lg bg-psu-600 px-4 text-sm font-semibold text-white hover:bg-psu-700"
                aria-label={`Review ${row.code} v${row.version}`}
              >
                Review
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export default function DirectorTemplateApprovals() {
  const { code, version } = useParams();
  const director = useAccount("director");
  const me = director?.director_id ?? "";

  if (code && version) {
    return (
      <DirectorLayout title={`${code} v${version}`}>
        <VersionReview role="director" me={me} code={code} version={version} base={BASE} />
      </DirectorLayout>
    );
  }
  if (code) {
    return (
      <DirectorLayout title={code}>
        <TemplateTimeline role="director" me={me} code={code} base={BASE} />
      </DirectorLayout>
    );
  }
  return (
    <DirectorLayout title="Form approvals">
      <div className="max-w-5xl space-y-5">
        <p className="max-w-[65ch] text-sm text-slate-600">
          A new version of an official form is used only after you approve it. Read what changed and the sample first; nobody approves a version they made.
        </p>
        <Waiting />
        <section aria-labelledby="every-form" className="space-y-3">
          <h2 id="every-form" className="text-[16px] font-bold text-slate-900">
            Every form
          </h2>
          <LibraryList role="director" base={BASE} />
        </section>
      </div>
    </DirectorLayout>
  );
}
