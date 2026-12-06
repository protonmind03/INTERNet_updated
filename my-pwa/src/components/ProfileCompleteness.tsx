/*
| A supervisor's profile completeness (Plan B Task 9, design B section 8).
|
| The meter counts the Required and Coordinator-Verified fields; the banner
| shows until it is full, and says what each missing field holds up. It is
| quiet on purpose: a thin bar, the brass colour for progress, the words of
| what to do. No motion beyond the bar growing once when it first shows.
*/
/** `by`: who fills the field, the supervisor ("you") or the coordinator (Plan B Task 10, fix round 1). */
export type MissingField = { field: string; label: string; blocks: string[]; by?: "you" | "coordinator" };
export type Completeness = { percent: number; missing: MissingField[] };

const BLOCKS: Record<string, string> = {
  everything: "holds up everything",
  registration: "needed to register",
  dtr_certification: "holds up certifying time records",
  fm13: "holds up signing the final evaluation",
  verification: "holds up verification",
  approvals: "holds up all approvals",
};

/** What a missing field holds up, in a phrase, or nothing when it holds up nothing. */
function holdsUp(blocks: string[]): string {
  const seen = new Set<string>();
  const phrases = blocks
    .map((block) => BLOCKS[block] ?? block)
    .filter((phrase) => !seen.has(phrase) && seen.add(phrase));
  return phrases.join(", ");
}

/** The thin bar and the number. */
export function CompletenessMeter({ percent }: { percent: number }) {
  return (
    <div className="flex items-center gap-3" role="img" aria-label={`Profile ${percent} percent complete`}>
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-psu-100">
        <div
          className="h-full origin-left rounded-full bg-gold-500 transition-transform duration-500 motion-reduce:transition-none"
          style={{ transform: `scaleX(${Math.max(0, Math.min(100, percent)) / 100})` }}
        />
      </div>
      <span className="w-10 text-right text-sm font-semibold tabular-nums text-psu-900">{percent}%</span>
    </div>
  );
}

/**
 * The banner, until the profile is complete. `audience` changes whose job the
 * missing fields are: a supervisor completes theirs on the Profile page, the
 * coordinator records the verified ones on the supervisor's record.
 */
export default function ProfileCompleteness({
  completeness,
  audience,
}: {
  completeness: Completeness | null | undefined;
  audience: "supervisor" | "coordinator";
}) {
  if (!completeness || completeness.missing.length === 0) return null;
  const lead =
    audience === "supervisor"
      ? "Your profile is not complete yet."
      : "This profile is not complete yet.";
  return (
    <section aria-label="Profile completeness" className="rounded-xl border border-gold-200 bg-gold-50 px-4 py-3.5">
      <p className="text-sm font-semibold text-psu-900">{lead}</p>
      <div className="mt-2">
        <CompletenessMeter percent={completeness.percent} />
      </div>
      <ul className="mt-3 space-y-1 text-sm text-slate-700">
        {completeness.missing.map((item) => {
          const note = holdsUp(item.blocks);
          return (
            <li key={item.field}>
              <span className="font-medium text-slate-900">{item.label}</span>
              {note && <span className="text-slate-500"> {"\u2013"} {note}</span>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
