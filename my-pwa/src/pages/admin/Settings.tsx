import { useEffect, useState } from "react";
import { Card, ErrorNotice, SkeletonRows, StatusBadge } from "../../components/ui";
import AdminLayout from "../../layouts/AdminLayout";
import { API_URL, withAdminAuth } from "../../lib/api";
import { errorText, toast } from "../../lib/toast";
import { adminRequest } from "./request";

/*
|--------------------------------------------------------------------------
| SETTINGS CENTER & PRIVACY TOOLS (Plan D Task 10)
|--------------------------------------------------------------------------
*/

type SettingsMap = Record<string, string | number | boolean>;
type PrivacyRequest = {
  id: number;
  subject_kind: string;
  subject_id: string;
  kind: "export" | "delete";
  status: "open" | "completed" | "refused";
  reason: string;
  created_at: string;
};

export default function AdminSettings() {
  const [settings, setSettings] = useState<SettingsMap | null>(null);
  const [requests, setRequests] = useState<PrivacyRequest[]>([]);
  const [error, setError] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  // Privacy request form
  const [subjectKind, setSubjectKind] = useState("student");
  const [subjectId, setSubjectId] = useState("");
  const [reqKind, setReqKind] = useState<"export" | "delete">("export");
  const [reason, setReason] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      adminRequest<{ settings: SettingsMap }>("/api/admin/settings", { signal: controller.signal }),
      adminRequest<{ requests: PrivacyRequest[] }>("/api/admin/privacy/requests", { signal: controller.signal }),
    ])
      .then(([s, p]) => {
        setSettings(s.settings);
        setRequests(p.requests ?? []);
        setError("");
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(errorText(err, "Could not load settings."));
      });
    return () => controller.abort();
  }, [reload]);

  async function saveSetting(key: string, value: string | number | boolean) {
    setBusyKey(key);
    try {
      await adminRequest(`/api/admin/settings/${encodeURIComponent(key)}`, {
        method: "PUT",
        body: JSON.stringify({ value }),
      });
      toast.success("Setting saved and audited.");
      setReload((n) => n + 1);
    } catch (err) {
      toast.error(errorText(err, "Could not save setting."));
    } finally {
      setBusyKey(null);
    }
  }

  async function submitPrivacyRequest(e: React.FormEvent) {
    e.preventDefault();
    if (!subjectId.trim()) return;
    setBusyKey("privacy-create");
    try {
      await adminRequest("/api/admin/privacy/requests", {
        method: "POST",
        body: JSON.stringify({ subjectKind, subjectId: subjectId.trim(), kind: reqKind, reason: reason.trim() }),
      });
      toast.success("Privacy request logged.");
      setSubjectId("");
      setReason("");
      setReload((n) => n + 1);
    } catch (err) {
      toast.error(errorText(err, "Could not create privacy request."));
    } finally {
      setBusyKey(null);
    }
  }

  async function exportZip(id: number) {
    setBusyKey(`exp-${id}`);
    try {
      const res = await fetch(`${API_URL}/api/admin/privacy/requests/${id}/export`, withAdminAuth({ method: "POST" }));
      if (!res.ok) throw new Error("Export failed");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `data-export-${id}.zip`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success("Export ZIP downloaded.");
      setReload((n) => n + 1);
    } catch (err) {
      toast.error(errorText(err, "Could not export data."));
    } finally {
      setBusyKey(null);
    }
  }

  async function runDelete(id: number) {
    setBusyKey(`del-${id}`);
    try {
      await adminRequest(`/api/admin/privacy/requests/${id}/delete`, { method: "POST" });
      toast.success("Deletion completed.");
      setReload((n) => n + 1);
    } catch (err) {
      toast.error(errorText(err, "Deletion refused."));
      setReload((n) => n + 1);
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <AdminLayout title="Settings & privacy">
      <div className="max-w-4xl space-y-4">
        <Card className="p-4 sm:p-5">
          <h2 className="text-[16px] font-bold text-slate-900">Programme settings</h2>
          <p className="mt-1 text-sm text-slate-600">Every change is validated and recorded in the immutable audit log.</p>

          {error ? (
            <div className="mt-3"><ErrorNotice message={error} onRetry={() => setReload((n) => n + 1)} /></div>
          ) : settings === null ? (
            <div className="mt-3"><SkeletonRows rows={4} /></div>
          ) : (
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <NumberSetting
                key={`photo_retention_days:${String(settings.photo_retention_days ?? 90)}`}
                label="Time-in photo retention (days, 7-365)"
                value={Number(settings.photo_retention_days ?? 90)}
                min={7}
                max={365}
                busy={busyKey === "photo_retention_days"}
                onSave={(v) => void saveSetting("photo_retention_days", v)}
              />
              <NumberSetting
                key={`at_risk_absence_days:${String(settings.at_risk_absence_days ?? 5)}`}
                label="At-risk consecutive absence days (1-30)"
                value={Number(settings.at_risk_absence_days ?? 5)}
                min={1}
                max={30}
                busy={busyKey === "at_risk_absence_days"}
                onSave={(v) => void saveSetting("at_risk_absence_days", v)}
              />
              <NumberSetting
                key={`notify_per_minute:${String(settings.notify_per_minute ?? 60)}`}
                label="Notification send rate per minute (1-600)"
                value={Number(settings.notify_per_minute ?? 60)}
                min={1}
                max={600}
                busy={busyKey === "notify_per_minute"}
                onSave={(v) => void saveSetting("notify_per_minute", v)}
              />
              <TextSetting
                key={`academic_year:${String(settings.academic_year ?? "2025-2026")}`}
                label="Academic year (YYYY-YYYY)"
                value={String(settings.academic_year ?? "2025-2026")}
                busy={busyKey === "academic_year"}
                onSave={(v) => void saveSetting("academic_year", v)}
              />
              <TextSetting
                key={`notification_footer:${String(settings.notification_footer ?? "")}`}
                label="Notification footer text"
                value={String(settings.notification_footer ?? "")}
                busy={busyKey === "notification_footer"}
                onSave={(v) => void saveSetting("notification_footer", v)}
              />
            </div>
          )}
        </Card>

        <Card className="p-4 sm:p-5">
          <h2 className="text-[16px] font-bold text-slate-900">Data-subject privacy requests (RA 10173)</h2>
          <p className="mt-1 text-sm text-slate-600">
            Export a subject's own records as ZIP, or process deletion requests (refused automatically during the 5-year academic retention window).
          </p>

          <form onSubmit={submitPrivacyRequest} className="mt-4 grid gap-3 sm:grid-cols-4">
            <select
              aria-label="Subject role"
              value={subjectKind}
              onChange={(e) => setSubjectKind(e.target.value)}
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
            >
              <option value="student">Student</option>
              <option value="supervisor">Supervisor</option>
              <option value="coordinator">Coordinator</option>
              <option value="director">Director</option>
            </select>
            <input
              type="text"
              value={subjectId}
              onChange={(e) => setSubjectId(e.target.value)}
              placeholder="Account ID (e.g. 26-LN-001)"
              required
              className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
            <select
              aria-label="Request type"
              value={reqKind}
              onChange={(e) => setReqKind(e.target.value as "export" | "delete")}
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
            >
              <option value="export">Export ZIP</option>
              <option value="delete">Deletion</option>
            </select>
            <button
              type="submit"
              disabled={busyKey === "privacy-create"}
              className="rounded-lg bg-[#0A2540] px-3 py-2 text-sm font-medium text-white hover:bg-[#103457]"
            >
              Log request
            </button>
          </form>

          {requests.length > 0 && (
            <ul className="mt-4 divide-y divide-slate-100 border-t border-slate-100">
              {requests.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm">
                  <div>
                    <span className="font-medium text-slate-900">
                      {r.kind.toUpperCase()} · {r.subject_kind} {r.subject_id}
                    </span>{" "}
                    <StatusBadge
                      status={r.status}
                      tone={r.status === "completed" ? "good" : r.status === "refused" ? "bad" : "neutral"}
                    />
                    {r.reason && <p className="text-xs text-slate-600">{r.reason}</p>}
                  </div>
                  <div className="flex gap-2">
                    {r.kind === "export" && (
                      <button
                        type="button"
                        disabled={busyKey === `exp-${r.id}`}
                        onClick={() => void exportZip(r.id)}
                        className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        Download ZIP
                      </button>
                    )}
                    {r.kind === "delete" && r.status === "open" && (
                      <button
                        type="button"
                        disabled={busyKey === `del-${r.id}`}
                        onClick={() => void runDelete(r.id)}
                        className="rounded-md border border-red-300 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50"
                      >
                        Process deletion
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </AdminLayout>
  );
}

function NumberSetting({
  label,
  value,
  min,
  max,
  busy,
  onSave,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  busy: boolean;
  onSave: (val: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  return (
    <div className="rounded-lg border border-slate-200 p-3">
      <label className="block text-xs font-medium text-slate-700">{label}</label>
      <div className="mt-1.5 flex gap-2">
        <input
          type="number"
          min={min}
          max={max}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm"
        />
        <button
          type="button"
          disabled={busy}
          onClick={() => onSave(Number(draft))}
          className="rounded-md bg-[#0A2540] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#103457] disabled:opacity-60"
        >
          Save
        </button>
      </div>
    </div>
  );
}

function TextSetting({
  label,
  value,
  busy,
  onSave,
}: {
  label: string;
  value: string;
  busy: boolean;
  onSave: (val: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  return (
    <div className="rounded-lg border border-slate-200 p-3">
      <label className="block text-xs font-medium text-slate-700">{label}</label>
      <div className="mt-1.5 flex gap-2">
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm"
        />
        <button
          type="button"
          disabled={busy}
          onClick={() => onSave(draft)}
          className="rounded-md bg-[#0A2540] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#103457] disabled:opacity-60"
        >
          Save
        </button>
      </div>
    </div>
  );
}
