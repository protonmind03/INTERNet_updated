import { useEffect, useState } from "react";
import { Card, ErrorNotice, SkeletonRows, StatusBadge } from "../../components/ui";
import AdminLayout from "../../layouts/AdminLayout";
import { API_URL } from "../../lib/api";
import { errorText } from "../../lib/toast";
import { adminRequest } from "./request";

/*
|--------------------------------------------------------------------------
| ERROR DASHBOARD (Plan D Task 7)
|--------------------------------------------------------------------------
|
| Shows:
| 1. Live dependency readiness from /api/health/ready (database, storage,
|    email transport, job queue, push).
| 2. Grouped server, browser, and service-worker errors by fingerprint
|    (count, affected hashed accounts, release SHA, sample request ID).
| 3. Anonymous "Report a problem" submissions from users.
|
*/

type GroupedError = {
  fingerprint: string;
  source: "server" | "browser" | "service_worker";
  route: string;
  label: string;
  detail: string;
  count: number;
  first_seen: string;
  last_seen: string;
  affected_accounts: number;
  release: string;
  sample_req_id: string;
};

type UserReport = {
  id: number;
  role: string;
  route: string;
  app_version: string;
  text: string;
  request_ids: string[];
  created_at: string;
};

type ReadyResponse = {
  status: string;
  checks?: {
    database?: { status: string; latencyMs?: number };
    storage?: { status: string; kind?: string };
    email?: { status: string; transport?: string };
    queue?: { status: string; state?: string };
    push?: { status: string };
  };
};

type WindowDays = 1 | 7 | 30;

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

function depTone(status?: string): "good" | "neutral" | "bad" {
  if (status === "ok") return "good";
  if (status === "unconfigured" || status === "starting") return "neutral";
  return "bad";
}

export default function AdminErrors() {
  const [days, setDays] = useState<WindowDays>(7);
  const [errors, setErrors] = useState<GroupedError[] | null>(null);
  const [reports, setReports] = useState<UserReport[]>([]);
  const [ready, setReady] = useState<ReadyResponse | null>(null);
  const [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

    adminRequest<{ errors: GroupedError[]; user_reports: UserReport[] }>(
      `/api/admin/errors?since=${encodeURIComponent(since)}`,
      { signal: controller.signal }
    )
      .then((data) => {
        setErrors(data.errors);
        setReports(data.user_reports ?? []);
        setLoadError("");
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setLoadError(errorText(err, "Could not load the error dashboard."));
        }
      });

    fetch(`${API_URL}/api/health/ready`, { signal: controller.signal })
      .then((res) => res.json())
      .then((data: ReadyResponse) => setReady(data))
      .catch(() => {
        if (!controller.signal.aborted) setReady({ status: "unavailable" });
      });

    return () => controller.abort();
  }, [days, reload]);

  return (
    <AdminLayout
      title="Errors & health"
      actions={
        <div className="flex items-center gap-1.5">
          {([1, 7, 30] as WindowDays[]).map((w) => (
            <button
              key={w}
              type="button"
              onClick={() => setDays(w)}
              aria-pressed={days === w}
              className={`rounded-lg px-2.5 py-1.5 text-xs font-medium ${
                days === w
                  ? "bg-[#0A2540] text-white"
                  : "border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
              }`}
            >
              {w === 1 ? "24h" : `${w}d`}
            </button>
          ))}
        </div>
      }
    >
      <div className="max-w-4xl space-y-4">
        <Card className="p-4 sm:p-5">
          <h2 className="text-[16px] font-bold text-slate-900">Dependencies</h2>
          <p className="mt-1 text-sm text-slate-600">Live readiness checks from /api/health/ready.</p>
          {ready === null ? (
            <div className="mt-3"><SkeletonRows rows={2} /></div>
          ) : (
            <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-5">
              {[
                { name: "Database", status: ready.checks?.database?.status ?? "unknown", sub: ready.checks?.database?.latencyMs !== undefined ? `${ready.checks.database.latencyMs} ms` : "" },
                { name: "Storage", status: ready.checks?.storage?.status ?? "unknown", sub: ready.checks?.storage?.kind ?? "" },
                { name: "Email", status: ready.checks?.email?.status ?? "unknown", sub: ready.checks?.email?.transport ?? "" },
                { name: "Queue", status: ready.checks?.queue?.status ?? "unknown", sub: ready.checks?.queue?.state ?? "" },
                { name: "Push", status: ready.checks?.push?.status ?? "unknown", sub: "" },
              ].map((dep) => (
                <div key={dep.name} className="rounded-lg border border-slate-200 p-2.5">
                  <dt className="text-xs font-medium text-slate-600">{dep.name}</dt>
                  <dd className="mt-1 flex items-center gap-1.5">
                    <StatusBadge status={dep.status} tone={depTone(dep.status)} />
                  </dd>
                  {dep.sub && <p className="mt-1 text-[11px] text-slate-500">{dep.sub}</p>}
                </div>
              ))}
            </dl>
          )}
        </Card>

        <Card className="p-4 sm:p-5">
          <h2 className="text-[16px] font-bold text-slate-900">Grouped errors</h2>
          <p className="mt-1 text-sm text-slate-600">
            Server, browser, and service-worker faults grouped by fingerprint. Alerts email admins once per hour if any exceeds 20 in 10 minutes.
          </p>
          {loadError ? (
            <div className="mt-3">
              <ErrorNotice message={loadError} onRetry={() => setReload((n) => n + 1)} />
            </div>
          ) : errors === null ? (
            <div className="mt-3"><SkeletonRows rows={4} /></div>
          ) : errors.length === 0 ? (
            <p className="mt-3 text-sm text-slate-600">No errors recorded in this window.</p>
          ) : (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[600px] text-left text-sm">
                <thead className="border-b border-slate-200 text-xs uppercase text-slate-500">
                  <tr>
                    <th scope="col" className="py-2 pr-3 font-medium">Error &amp; route</th>
                    <th scope="col" className="py-2 pr-3 font-medium">Source</th>
                    <th scope="col" className="py-2 pr-3 text-right font-medium">Count</th>
                    <th scope="col" className="py-2 pr-3 text-right font-medium">Users</th>
                    <th scope="col" className="py-2 pr-3 font-medium">Release / Req ID</th>
                    <th scope="col" className="py-2 font-medium">Last seen</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {errors.map((err) => (
                    <tr key={err.fingerprint} className="align-top">
                      <td className="py-2.5 pr-3">
                        <p className="font-medium text-slate-900">{err.label}</p>
                        {err.route && <p className="font-mono text-xs text-slate-600">{err.route}</p>}
                        {err.detail && <p className="mt-0.5 font-mono text-[11px] text-slate-500">{err.detail}</p>}
                      </td>
                      <td className="py-2.5 pr-3">
                        <StatusBadge
                          status={err.source}
                          tone={err.source === "server" ? "bad" : "neutral"}
                        />
                      </td>
                      <td className="py-2.5 pr-3 text-right tabular-nums font-semibold text-slate-900">
                        {err.count}
                      </td>
                      <td className="py-2.5 pr-3 text-right tabular-nums text-slate-700">
                        {err.affected_accounts}
                      </td>
                      <td className="py-2.5 pr-3 font-mono text-xs text-slate-600">
                        <div>{err.release || "—"}</div>
                        {err.sample_req_id && (
                          <div className="text-[11px] text-slate-500">{err.sample_req_id}</div>
                        )}
                      </td>
                      <td className="py-2.5 text-xs text-slate-600">{formatTime(err.last_seen)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card className="p-4 sm:p-5">
          <h2 className="text-[16px] font-bold text-slate-900">User problem reports</h2>
          <p className="mt-1 text-sm text-slate-600">
            Submitted via "Report a problem". Contains no personal data.
          </p>
          {reports.length === 0 ? (
            <p className="mt-3 text-sm text-slate-600">No problem reports in this window.</p>
          ) : (
            <ul className="mt-3 divide-y divide-slate-100 border-t border-slate-100">
              {reports.map((rep) => (
                <li key={rep.id} className="py-3">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
                    <StatusBadge status={rep.role} tone="neutral" />
                    <span className="font-mono">{rep.route || "/"}</span>
                    {rep.app_version && <span>v{rep.app_version}</span>}
                    <span className="ml-auto">{formatTime(rep.created_at)}</span>
                  </div>
                  <p className="mt-1.5 text-sm text-slate-900">{rep.text}</p>
                  {rep.request_ids.length > 0 && (
                    <p className="mt-1 font-mono text-[11px] text-slate-500">
                      Request IDs: {rep.request_ids.join(", ")}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </AdminLayout>
  );
}
