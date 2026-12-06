import { Link } from "react-router-dom";
import { placementStatusWords } from "../../lib/placement";
import type { Intern } from "./useSupervisorWork";

/*
| Where the supervisor's interns are placed (Plan B Task 10, fix round 1):
| each intern's department and deployment status, from their open
| deployment. An intern still in the company's "Unassigned" department is
| called out first, because their department is not recorded yet and the
| coordinator records it. Below the review queue: facts, not work.
| Read from the interns list Review already loads; nothing polls.
*/

const SHOWN = 6;

/** Still in "Unassigned": deployed to the company, no department yet. */
const unassigned = (intern: Intern) => Boolean(intern.deployment_status) && !intern.department;

export default function InternPlacements({ interns }: { interns: Intern[] }) {
  if (interns.length === 0) return null;
  const waiting = interns.filter(unassigned);
  // The ones without a department first, then by name (the list's own order).
  const ordered = [...waiting, ...interns.filter((intern) => !unassigned(intern))];
  const shown = ordered.slice(0, SHOWN);
  return (
    <section aria-labelledby="placement-title" className="card-hairline rounded-2xl px-4 py-3">
      <div className="flex items-baseline justify-between gap-3">
        <h2 id="placement-title" className="text-[15px] font-bold text-slate-900">
          Placement
        </h2>
        {interns.length > SHOWN && (
          <Link to="/supervisor/interns" className="text-[13px] font-semibold text-psu-700 underline-offset-2 hover:underline">
            See all {interns.length}
          </Link>
        )}
      </div>
      {waiting.length > 0 && (
        <p className="mt-1 text-[13.5px] text-slate-700">
          <b className="tabular text-slate-900">{waiting.length}</b> {waiting.length === 1 ? "intern has" : "interns have"} no department yet. Your coordinator records it.
        </p>
      )}
      <ul className="mt-2 divide-y divide-(--role-hairline)">
        {shown.map((intern) => (
          <li key={intern.student_id} className="flex items-baseline justify-between gap-3 py-2">
            <span className="min-w-0">
              <Link
                to={`/supervisor/interns/${encodeURIComponent(intern.student_id)}`}
                className="block truncate text-[14px] font-semibold text-slate-900 hover:underline"
              >
                {intern.name}
              </Link>
              <span className={`block truncate text-[13px] ${unassigned(intern) ? "font-semibold text-gold-800" : "text-slate-600"}`}>
                {intern.department ?? (intern.deployment_status ? "No department yet" : "No deployment recorded")}
              </span>
            </span>
            {intern.deployment_status && (
              <span className="shrink-0 text-[12.5px] font-bold text-slate-700">{placementStatusWords(intern.deployment_status)}</span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
