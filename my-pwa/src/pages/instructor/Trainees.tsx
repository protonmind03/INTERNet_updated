import FilterPanel, { type FilterDimensionConfig, type SortOption } from "../../components/filters/FilterPanel";
import { INSTRUCTOR_TRAINEE_PRESETS } from "../../components/filters/presets";
import { Card, EmptyState, ErrorNotice, ProgressBar, SkeletonRows, StatusBadge } from "../../components/ui";
import { useQueryFilter } from "../../lib/useQueryFilter";
import InstructorLayout from "./InstructorLayout";

/*
|--------------------------------------------------------------------------
| THE INSTRUCTOR'S TRAINEES (Plan B Task 6 + Plan C Task 8)
|--------------------------------------------------------------------------
|
| Powered by the unified filter engine (/api/q/trainees) scoped strictly
| to the sections this instructor teaches, with C3 quick-filter chips,
| URL-synced filters, offline cache banner, and CSV/XLSX export.
|
*/

type TraineeFactRow = {
  student_id: string;
  name: string;
  email: string;
  required_hours: number;
  hours_rendered: number;
  hours_band: string;
  deployment_status: string | null;
  needs_support: boolean;
  docs_missing: number;
  docs_pending: number;
};

const DIMENSIONS: FilterDimensionConfig[] = [
  { dim: "block_id", label: "Section / block", allLabel: "All my sections" },
  {
    dim: "hours_band",
    label: "Hours progress",
    staticOptions: [
      { id: "0-25", label: "0–25%" },
      { id: "25-50", label: "25–50%" },
      { id: "50-75", label: "50–75%" },
      { id: "75-99", label: "75–99%" },
      { id: "100", label: "100% completed" },
    ],
  },
  {
    dim: "deployment_status",
    label: "Deployment status",
    staticOptions: [
      { id: "deployed", label: "Deployed" },
      { id: "unassigned", label: "Not yet deployed" },
      { id: "completed", label: "Completed" },
      { id: "on_leave", label: "On leave" },
    ],
  },
  { dim: "needs_support", label: "Needs support", kind: "boolean" },
];

const SORTS: SortOption[] = [
  { value: "name_asc", label: "Name (A–Z)" },
  { value: "hours_desc", label: "Hours rendered (high)" },
  { value: "hours_asc", label: "Hours rendered (low)" },
  { value: "activity_desc", label: "Most recent activity" },
];

export default function InstructorTrainees() {
  const filter = useQueryFilter<TraineeFactRow>("trainees", {
    role: "coordinator",
    presets: INSTRUCTOR_TRAINEE_PRESETS,
    defaultSort: "name_asc",
    pageSize: 50,
  });

  const { rows, total, page, size, loading, error } = filter.query;
  const totalPages = Math.max(1, Math.ceil(total / size));

  return (
    <InstructorLayout title="Trainees" subtitle="In the sections you teach">
      <div className="space-y-4">
        <FilterPanel
          filter={filter}
          dimensions={DIMENSIONS}
          sorts={SORTS}
          showExport
          searchPlaceholder="Search trainee name, student ID, or email…"
        />

        {error && <ErrorNotice message={error} onRetry={filter.refresh} />}

        <Card>
          {loading && rows.length === 0 ? (
            <SkeletonRows rows={4} />
          ) : rows.length === 0 ? (
            <EmptyState
              icon="users"
              title="No matching trainees"
              description={
                filter.activeCount > 0
                  ? "Try clearing one of your active filters."
                  : "Trainees appear once the coordinator places them in your sections."
              }
            />
          ) : (
            <>
              <ul className="divide-y divide-slate-100">
                {rows.map((row) => {
                  const required = Number(row.required_hours) || 0;
                  const rendered = Number(row.hours_rendered) || 0;
                  const percent = required > 0 ? Math.min(100, Math.round((rendered / required) * 100)) : 0;
                  return (
                    <li key={row.student_id} className="px-4 py-3 sm:px-5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <p className="text-sm font-semibold text-slate-900">{row.name}</p>
                          <p className="text-xs text-slate-500">
                            {row.student_id}
                            {row.deployment_status ? ` · ${row.deployment_status}` : ""}
                            {row.docs_pending > 0 ? ` · ${row.docs_pending} pending docs` : ""}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          {row.needs_support && <StatusBadge status="Needs support" tone="waiting" />}
                          <span className="text-xs font-semibold tabular-nums text-slate-700">
                            {rendered.toFixed(1)} / {required} h ({percent}%)
                          </span>
                        </div>
                      </div>
                      <div className="mt-2">
                        <ProgressBar value={percent} />
                      </div>
                    </li>
                  );
                })}
              </ul>
              {totalPages > 1 && (
                <div className="flex items-center justify-between border-t border-slate-100 px-4 py-3 text-xs text-slate-600 sm:px-5">
                  <span>
                    Page {page} of {totalPages} ({total.toLocaleString()} total)
                  </span>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={page <= 1}
                      onClick={() => filter.setPage(page - 1)}
                      className="min-h-10 rounded-lg border border-slate-300 px-3 font-semibold disabled:opacity-40"
                    >
                      Previous
                    </button>
                    <button
                      type="button"
                      disabled={page >= totalPages}
                      onClick={() => filter.setPage(page + 1)}
                      className="min-h-10 rounded-lg border border-slate-300 px-3 font-semibold disabled:opacity-40"
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </Card>
      </div>
    </InstructorLayout>
  );
}
