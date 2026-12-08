import { useState } from "react";
import { Card } from "../../components/ui";
import AdminLayout from "../../layouts/AdminLayout";
import { errorText } from "../../lib/toast";
import { adminRequest } from "./request";

/*
|--------------------------------------------------------------------------
| CAMPUS ONBOARDING WIZARD (Plan D Task 10)
|--------------------------------------------------------------------------
*/

type OnboardResult = {
  campus: { id: number; code: string; name: string };
  collegesCreated: number;
  programsCreated: number;
  coordinator: { id: string; email: string; oneTimePassword: string };
};

export default function AdminCampusWizard() {
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [collegeCode, setCollegeCode] = useState("");
  const [collegeName, setCollegeName] = useState("");
  const [programCode, setProgramCode] = useState("");
  const [programName, setProgramName] = useState("");
  const [requiredHours, setRequiredHours] = useState("300");
  const [coordId, setCoordId] = useState("");
  const [coordName, setCoordName] = useState("");
  const [coordEmail, setCoordEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<OnboardResult | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    setResult(null);
    try {
      const created = await adminRequest<OnboardResult>("/api/admin/campuses/onboard", {
        method: "POST",
        body: JSON.stringify({
          code: code.trim().toUpperCase(),
          name: name.trim(),
          colleges: collegeName.trim()
            ? [
                {
                  code: collegeCode.trim() || undefined,
                  name: collegeName.trim(),
                  programs:
                    programName.trim() && programCode.trim()
                      ? [{ code: programCode.trim(), name: programName.trim(), requiredHours: Number(requiredHours) || 180 }]
                      : [],
                },
              ]
            : [],
          coordinator: {
            id: coordId.trim(),
            name: coordName.trim(),
            email: coordEmail.trim(),
          },
        }),
      });
      setResult(created);
    } catch (err) {
      setError(errorText(err, "Could not onboard campus."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AdminLayout title="Campus onboarding">
      <div className="max-w-3xl space-y-4">
        <Card className="p-4 sm:p-5">
          <h2 className="text-[16px] font-bold text-slate-900">Set up a new campus</h2>
          <p className="mt-1 text-sm text-slate-600">
            Creates the campus, its first college and program, and the first campus-scoped coordinator with a one-time password.
          </p>

          <form onSubmit={submit} className="mt-4 space-y-4">
            <fieldset className="grid gap-3 sm:grid-cols-2">
              <legend className="text-xs font-semibold uppercase text-slate-500">1. Campus</legend>
              <input type="text" required value={code} onChange={(e) => setCode(e.target.value)} placeholder="Code (e.g. UR)" className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
              <input type="text" required value={name} onChange={(e) => setName(e.target.value)} placeholder="Campus name (e.g. Urdaneta)" className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            </fieldset>

            <fieldset className="grid gap-3 sm:grid-cols-2">
              <legend className="text-xs font-semibold uppercase text-slate-500">2. First college &amp; program</legend>
              <input type="text" value={collegeCode} onChange={(e) => setCollegeCode(e.target.value)} placeholder="College code (e.g. CCS)" className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
              <input type="text" value={collegeName} onChange={(e) => setCollegeName(e.target.value)} placeholder="College name" className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
              <input type="text" value={programCode} onChange={(e) => setProgramCode(e.target.value)} placeholder="Program code (e.g. BSIT)" className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
              <input type="text" value={programName} onChange={(e) => setProgramName(e.target.value)} placeholder="Program name" className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
              <input type="number" min={0} max={5000} value={requiredHours} onChange={(e) => setRequiredHours(e.target.value)} placeholder="Required hours" className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            </fieldset>

            <fieldset className="grid gap-3 sm:grid-cols-3">
              <legend className="text-xs font-semibold uppercase text-slate-500">3. First campus coordinator</legend>
              <input type="text" required value={coordId} onChange={(e) => setCoordId(e.target.value)} placeholder="Coordinator ID" className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
              <input type="text" required value={coordName} onChange={(e) => setCoordName(e.target.value)} placeholder="Full name" className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
              <input type="email" required value={coordEmail} onChange={(e) => setCoordEmail(e.target.value)} placeholder="Email" className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            </fieldset>

            {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-[#0A2540] px-4 py-2 text-sm font-medium text-white hover:bg-[#103457] disabled:opacity-60"
            >
              {busy ? "Creating…" : "Create campus"}
            </button>
          </form>

          {result && (
            <div role="status" className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">
              <p className="font-semibold">
                Campus {result.campus.name} ({result.campus.code}) created.
              </p>
              <p className="mt-1">
                Coordinator {result.coordinator.id} ({result.coordinator.email}) one-time password (shown once):{" "}
                <code className="rounded bg-white px-2 py-0.5 font-mono font-bold">{result.coordinator.oneTimePassword}</code>
              </p>
            </div>
          )}
        </Card>
      </div>
    </AdminLayout>
  );
}
