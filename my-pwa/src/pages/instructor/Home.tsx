import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Card, EmptyState, ErrorNotice, SkeletonRows, StatTile } from "../../components/ui";
import { errorText } from "../../lib/toast";
import { coordinatorRequest } from "../coordinator/request";
import InstructorLayout from "./InstructorLayout";

/*
|--------------------------------------------------------------------------
| THE INSTRUCTOR'S HOME (Plan B Task 6)
|--------------------------------------------------------------------------
|
| What an instructor opens first: the sections they teach this term, how many
| trainees need a follow-up, the weekly reports waiting for their review, and
| a count (never names) of trainees in their program who have no section yet,
| so the gap is visible and the coordinator can close it.
|
*/

type Section = {
  block_id: number;
  label: string;
  program: string;
  subject_code: string | null;
  term: string;
  trainees: number;
  needs_follow_up: number;
};

type Home = { sections: Section[]; needs_follow_up: number; pending_review: number; without_section: number };

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export default function InstructorHome() {
  const [home, setHome] = useState<Home | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      setHome(await coordinatorRequest<Home>("/api/instructor/home"));
      setError("");
    } catch (loadError) {
      setError(errorText(loadError, "Your sections could not be loaded."));
    }
  }, []);

  useEffect(() => {
    void Promise.resolve().then(load);
  }, [load]);

  return (
    <InstructorLayout title="Home" subtitle="Your sections this term">
      <div className="space-y-6">
        {error && <ErrorNotice message={error} onRetry={() => void load()} />}

        <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
          <StatTile label="Need a follow-up" value={home?.needs_follow_up ?? 0} loading={!home} icon="alert" tone={home && home.needs_follow_up > 0 ? "gold" : "neutral"} hint="Trainees at risk of finishing late" />
          <StatTile label="Waiting for your review" value={home?.pending_review ?? 0} loading={!home} icon="clipboard" tone="brand" hint="Weekly reports" />
          <div className="col-span-2 md:col-span-1">
            <StatTile
              label="In your program, no section"
              value={home?.without_section ?? 0}
              loading={!home}
              icon="users"
              tone="neutral"
              hint="Ask the coordinator to place them"
            />
          </div>
        </div>

        <section aria-labelledby="my-sections">
          <h2 id="my-sections" className="mb-3 text-lg font-bold text-slate-900">
            My sections
          </h2>
          {!home ? (
            <Card>
              <SkeletonRows rows={2} />
            </Card>
          ) : home.sections.length === 0 ? (
            <Card>
              <EmptyState
                icon="cap"
                title="No section yet this term"
                description="Your coordinator gives you the sections you teach. They appear here as soon as they do."
              />
            </Card>
          ) : (
            <ul className="grid gap-3 sm:grid-cols-2">
              {home.sections.map((section) => (
                <li key={`${section.block_id}-${section.subject_code ?? ""}`}>
                  <Link
                    to={`/instructor/trainees?section=${section.block_id}`}
                    className="card-hairline block rounded-xl p-4 transition-shadow hover:shadow-md focus-visible:outline-2 focus-visible:outline-offset-2"
                  >
                    <span className="flex items-baseline justify-between gap-3">
                      <span className="text-xl font-bold text-slate-900">{section.label}</span>
                      {section.subject_code && <span className="text-sm font-semibold text-slate-700">{section.subject_code}</span>}
                    </span>
                    <span className="mt-0.5 block text-sm text-slate-600">
                      {section.program} · {section.term}
                    </span>
                    <span className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm">
                      <span className="font-semibold text-slate-900">{plural(section.trainees, "trainee", "trainees")}</span>
                      <span className={section.needs_follow_up > 0 ? "font-semibold text-amber-800" : "text-slate-600"}>
                        {section.needs_follow_up > 0 ? `${section.needs_follow_up} to follow up` : "None to follow up"}
                      </span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </InstructorLayout>
  );
}
