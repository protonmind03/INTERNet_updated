import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Card, EmptyState, ErrorNotice, ProgressBar, SkeletonRows, StatusBadge } from "../../components/ui";
import { errorText } from "../../lib/toast";
import { coordinatorRequest } from "../coordinator/request";
import InstructorLayout from "./InstructorLayout";

/*
|--------------------------------------------------------------------------
| THE INSTRUCTOR'S TRAINEES (Plan B Task 6)
|--------------------------------------------------------------------------
|
| Everyone in the sections they teach, with the hours verified so far. The
| list is whatever the server lets this instructor see (their sections only).
|
*/

type Trainee = {
  student_id: string;
  name: string;
  company: string | null;
  program: string | null;
  section: string | null;
  required_hours: number;
  verified_hours: number;
  at_risk: boolean;
};

export default function InstructorTrainees() {
  const [params, setParams] = useSearchParams();
  const [trainees, setTrainees] = useState<Trainee[] | null>(null);
  const [error, setError] = useState("");
  const section = params.get("section");

  const load = useCallback(async () => {
    try {
      const data = await coordinatorRequest<{ trainees: Trainee[] }>("/api/instructor/trainees");
      setTrainees(data.trainees);
      setError("");
    } catch (loadError) {
      setError(errorText(loadError, "Your trainees could not be loaded."));
    }
  }, []);

  useEffect(() => {
    void Promise.resolve().then(load);
  }, [load]);

  const sections = useMemo(() => [...new Set((trainees ?? []).map((row) => row.section).filter((value): value is string => Boolean(value)))], [trainees]);
  const shown = (trainees ?? []).filter((row) => !section || row.section === section);

  return (
    <InstructorLayout title="Trainees" subtitle="In the sections you teach">
      <div className="space-y-4">
        {error && <ErrorNotice message={error} onRetry={() => void load()} />}
        {sections.length > 1 && (
          <div className="flex flex-wrap gap-2" role="group" aria-label="Section">
            {[null, ...sections].map((name) => (
              <button
                key={name ?? "all"}
                type="button"
                aria-pressed={section === name || (!section && name === null)}
                onClick={() => setParams(name ? { section: name } : {})}
                className={`min-h-11 rounded-full border px-4 text-sm font-semibold ${
                  section === name || (!section && name === null) ? "border-[#121a5e] bg-[#121a5e] text-white" : "border-slate-300 bg-white text-slate-800"
                }`}
              >
                {name ?? "All sections"}
              </button>
            ))}
          </div>
        )}
        <Card>
          {!trainees ? (
            <SkeletonRows rows={4} />
          ) : shown.length === 0 ? (
            <EmptyState icon="users" title="No trainees here yet" description="Trainees appear once the coordinator places them in your sections." />
          ) : (
            <ul className="divide-y divide-slate-100">
              {shown.map((row) => {
                const percent = row.required_hours > 0 ? Math.min(100, Math.round((row.verified_hours / row.required_hours) * 100)) : 0;
                return (
                  <li key={row.student_id} className="px-4 py-3 sm:px-5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm font-semibold text-slate-900">{row.name}</p>
                      <span className="flex items-center gap-2 text-xs text-slate-600">
                        {row.at_risk && <StatusBadge status="Follow up" tone="waiting" />}
                        {row.section}
                      </span>
                    </div>
                    <p className="text-sm text-slate-600">{row.company || "No company yet"}</p>
                    <div className="mt-2 flex items-center gap-3">
                      <div className="min-w-0 flex-1">
                        <ProgressBar value={percent} label={`${row.name}: ${row.verified_hours} of ${row.required_hours} hours`} />
                      </div>
                      <span className="shrink-0 text-xs font-semibold text-slate-700">
                        {Math.round(row.verified_hours)} / {row.required_hours} h
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>
    </InstructorLayout>
  );
}
