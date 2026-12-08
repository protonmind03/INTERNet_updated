import { useState } from "react";
import { Button, Card } from "../../components/ui";
import DirectorLayout from "../../layouts/DirectorLayout";
import { API_URL, withDirectorAuth } from "../../lib/api";
import { saveCsv } from "../../lib/csv";
import { phToday } from "../../lib/phTime";
import { errorText, toast } from "../../lib/toast";
import { encodeSpec, type FilterSpec } from "../../lib/useQueryFilter";
import { directorRead } from "./request";
import { useChosenCollege } from "./useChosenCollege";

/*
| Campus exports (Phase 1.6 + Plan C F-27):
|   - Overview by college (respects chosen college if one is active)
|   - Trainees export via the unified query engine (/api/q/trainees/export)
|     in CSV or XLSX, always scoped to the Director's campus and chosen college.
*/

type Overview = {
  colleges: {
    college_id: number | null;
    college: string | null;
    interns: number;
    cleared: number;
    on_track: number;
    at_risk: number;
    agreements_ending: number;
  }[];
};

export default function DirectorReports() {
  const [busy, setBusy] = useState("");
  const [chosenCollege] = useChosenCollege();

  const run = async (name: string, build: () => Promise<void>) => {
    setBusy(name);
    try {
      await build();
      toast.success("Export ready to download.");
    } catch (error) {
      toast.error(errorText(error, "The export could not be built. Check your connection and try again."));
    } finally {
      setBusy("");
    }
  };

  const byCollege = () =>
    run("colleges", async () => {
      const data = await directorRead<Overview>("overview", "/api/director/overview");
      const rows = chosenCollege
        ? data.colleges.filter((row) => String(row.college_id ?? "") === String(chosenCollege))
        : data.colleges;
      saveCsv(
        [
          ["College", "Interns", "Cleared", "On track", "Needs support", "Agreements ending within 30 days"],
          ...rows.map((row) => [
            row.college ?? "No program yet",
            row.interns,
            row.cleared,
            row.on_track,
            row.at_risk,
            row.agreements_ending,
          ]),
        ],
        `campus-by-college-${phToday()}.csv`
      );
    });

  const exportTrainees = (format: "csv" | "xlsx") =>
    run(`trainees-${format}`, async () => {
      const spec: FilterSpec = {
        all: chosenCollege ? [{ dim: "college_id", op: "eq", values: [Number(chosenCollege)] }] : [],
        any: [],
        not: [],
      };
      const f = encodeSpec(spec);
      const res = await fetch(
        `${API_URL}/api/q/trainees/export`,
        withDirectorAuth({
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ f: f || undefined, format }),
        })
      );
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error || `Export failed (${res.status})`);
      }
      const created = (await res.json()) as { downloadUrl?: string; filename?: string };
      if (!created.downloadUrl) throw new Error("Export did not return a download link.");
      const dl = await fetch(`${API_URL}${created.downloadUrl}`, withDirectorAuth());
      if (!dl.ok) throw new Error(`Download failed (${dl.status})`);
      const blob = await dl.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = created.filename || `campus-trainees-${phToday()}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    });

  return (
    <DirectorLayout title="Reports">
      <Card>
        <ul className="divide-y divide-slate-100">
          <li className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center">
            <div className="min-w-0 flex-1">
              <h2 className="font-semibold text-(--role-ink)">The campus by college</h2>
              <p className="text-sm text-slate-700">
                Interns, cleared, on track, needs support, and agreements ending, one row per college
                {chosenCollege ? " (filtered to chosen college)" : ""}.
              </p>
            </div>
            <Button variant="secondary" icon="download" busy={busy === "colleges"} busyProcess="export" onClick={() => void byCollege()}>
              Download CSV
            </Button>
          </li>
          <li className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center">
            <div className="min-w-0 flex-1">
              <h2 className="font-semibold text-(--role-ink)">Trainees report</h2>
              <p className="text-sm text-slate-700">
                Hours rendered, deployment status, document progress, and support flags via the unified filter engine
                {chosenCollege ? " (filtered to chosen college)" : ""}.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" icon="download" busy={busy === "trainees-csv"} busyProcess="export" onClick={() => void exportTrainees("csv")}>
                Download CSV
              </Button>
              <Button variant="secondary" icon="download" busy={busy === "trainees-xlsx"} busyProcess="export" onClick={() => void exportTrainees("xlsx")}>
                Download XLSX
              </Button>
            </div>
          </li>
        </ul>
      </Card>
    </DirectorLayout>
  );
}
