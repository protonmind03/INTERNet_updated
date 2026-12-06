import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { CompletenessMeter, type Completeness } from "../../components/ProfileCompleteness";
import { API_URL, withSupervisorAuth } from "../../lib/api";

/*
| The supervisor's own profile on Review (Plan B Task 10, design B section 8):
| shown below the review queue, only while it is incomplete. What the
| supervisor can fill themselves gets the brass meter, what it holds up and
| "Complete your profile". What only the coordinator records (signing
| authority, valid ID, MOA, verification) is one quiet line: the supervisor
| cannot clear it, so it never asks them to (fix round 1). Nothing shows
| while it loads or when the profile is full; a failed load shows nothing
| (Profile has the details).
*/

const HOLDS_UP: Record<string, string> = {
  everything: "everything",
  dtr_certification: "certifying time records",
  fm13: "signing the final evaluation",
  verification: "your verification",
  approvals: "every approval",
};

/** "certifying time records and signing the final evaluation": what the missing fields hold up, once each. */
function holdsUpWords(missing: Completeness["missing"]): string {
  const words = [...new Set(missing.flatMap((item) => item.blocks).map((block) => HOLDS_UP[block]).filter(Boolean))];
  if (words.includes("everything")) return "everything";
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

export default function ProfileNudge({ supervisorId }: { supervisorId: string | undefined }) {
  const [completeness, setCompleteness] = useState<Completeness | null>(null);

  useEffect(() => {
    if (!supervisorId) return;
    let live = true;
    fetch(`${API_URL}/api/supervisors/${encodeURIComponent(supervisorId)}/profile`, withSupervisorAuth())
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (live && data?.completeness) setCompleteness(data.completeness as Completeness);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [supervisorId]);

  if (!completeness || completeness.missing.length === 0) return null;
  // Fields without `by` (an older API) are the supervisor's, as Profile asks of them.
  const mine = completeness.missing.filter((item) => item.by !== "coordinator");
  const theirs = completeness.missing.filter((item) => item.by === "coordinator");
  const waiting = theirs.length > 0 && (
    <p className="text-[13px] text-slate-600">Waiting on your coordinator to check: {theirs.map((item) => item.label).join(", ")}.</p>
  );
  if (mine.length === 0) return <div className="px-1">{waiting}</div>;
  const holdsUp = holdsUpWords(mine);
  const labels = mine.map((item) => item.label).join(", ");
  return (
    <section aria-labelledby="profile-nudge-title" className="rounded-xl border border-gold-200 bg-gold-50 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 id="profile-nudge-title" className="text-[15px] font-semibold text-psu-900">
          Your profile is {completeness.percent}% complete
        </h2>
        <div className="min-w-32 flex-1">
          <CompletenessMeter percent={completeness.percent} />
        </div>
        <Link to="/supervisor/profile" className="inline-flex min-h-11 items-center rounded-lg border-[1.5px] border-psu-600 bg-white px-3.5 text-sm font-bold text-psu-700 hover:bg-psu-50">
          Complete your profile
        </Link>
      </div>
      <p className="mt-1 text-sm text-slate-700">{holdsUp ? `Missing: ${labels}. It holds up ${holdsUp}.` : `Missing: ${labels}.`}</p>
      {waiting && <div className="mt-1">{waiting}</div>}
    </section>
  );
}
