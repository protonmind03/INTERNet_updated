import { useEffect, useState } from "react";
import { Button, Card, ErrorNotice, FormError, FormField, SkeletonRows, StatusBadge } from "../../components/ui";
import AdminLayout from "../../layouts/AdminLayout";
import { errorText, toast } from "../../lib/toast";
import { adminRequest } from "./request";

/*
|--------------------------------------------------------------------------
| ADMIN SECURITY: TOTP MFA, ACTIVE SESSIONS & IP ALLOW-LIST (Plan D, Task 4)
|--------------------------------------------------------------------------
*/

type MfaState = {
  enabled: boolean;
  confirmedAt: string | null;
  recoveryCodesRemaining: number;
};

type SessionRow = {
  id: string;
  device: string;
  ip: string;
  created_at: string;
  last_seen_at: string;
  current: boolean;
};

function formatManila(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("en-PH", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

export default function AdminSecurity() {
  const [mfa, setMfa] = useState<MfaState | null>(null);
  const [sessions, setSessions] = useState<SessionRow[] | null>(null);
  const [allowlistText, setAllowlistText] = useState("");
  const [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0);

  const [enrol, setEnrol] = useState<{ otpauthUrl: string; secret: string } | null>(null);
  const [code, setCode] = useState("");
  const [mfaError, setMfaError] = useState("");
  const [mfaBusy, setMfaBusy] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);

  const [ipError, setIpError] = useState("");
  const [ipBusy, setIpBusy] = useState(false);

  useEffect(() => {
    let live = true;
    Promise.all([
      adminRequest<MfaState>("/api/me/mfa"),
      adminRequest<{ sessions: SessionRow[] }>("/api/me/sessions"),
      adminRequest<{ admin_ip_allowlist: string[] }>("/api/admin/security"),
    ])
      .then(([mfaData, sessData, secData]) => {
        if (!live) return;
        setMfa(mfaData);
        setSessions(sessData.sessions);
        setAllowlistText(secData.admin_ip_allowlist.join("\n"));
        setLoadError("");
      })
      .catch((err) => {
        if (!live) return;
        setLoadError(errorText(err, "Security settings could not be loaded."));
      });
    return () => {
      live = false;
    };
  }, [reload]);

  const startEnrol = async () => {
    setMfaBusy(true);
    setMfaError("");
    setRecoveryCodes(null);
    try {
      const data = await adminRequest<{ otpauthUrl: string; secret: string }>("/api/me/mfa/enrol", { method: "POST" });
      setEnrol(data);
      setCode("");
    } catch (err) {
      setMfaError(errorText(err, "Could not start MFA setup."));
    } finally {
      setMfaBusy(false);
    }
  };

  const confirmEnrol = async () => {
    setMfaBusy(true);
    setMfaError("");
    try {
      const data = await adminRequest<{ recoveryCodes: string[] }>("/api/me/mfa/confirm", {
        method: "POST",
        body: { code: code.trim() },
      });
      setRecoveryCodes(data.recoveryCodes);
      setEnrol(null);
      setCode("");
      toast.success("Two-factor authentication is now enabled.");
      setReload((n) => n + 1);
    } catch (err) {
      setMfaError(errorText(err, "Could not confirm that code."));
    } finally {
      setMfaBusy(false);
    }
  };

  const revokeSession = async (sid: string) => {
    try {
      await adminRequest(`/api/me/sessions/${encodeURIComponent(sid)}`, { method: "DELETE" });
      setSessions((prev) => (prev ? prev.filter((s) => s.id !== sid) : prev));
      toast.success("Session signed out.");
    } catch (err) {
      toast.error(errorText(err, "Could not sign out that session."));
    }
  };

  const saveAllowlist = async () => {
    setIpBusy(true);
    setIpError("");
    try {
      const entries = allowlistText
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const data = await adminRequest<{ admin_ip_allowlist: string[] }>("/api/admin/security", {
        method: "PUT",
        body: { admin_ip_allowlist: entries },
      });
      setAllowlistText(data.admin_ip_allowlist.join("\n"));
      toast.success(
        data.admin_ip_allowlist.length
          ? `Saved ${data.admin_ip_allowlist.length} allowed network(s).`
          : "IP allow-list cleared (all networks allowed)."
      );
    } catch (err) {
      setIpError(errorText(err, "Could not save IP allow-list."));
    } finally {
      setIpBusy(false);
    }
  };

  return (
    <AdminLayout title="Security">
      <div className="max-w-4xl space-y-5">
        {loadError ? (
          <ErrorNotice message={loadError} onRetry={() => setReload((n) => n + 1)} />
        ) : !mfa || !sessions ? (
          <Card className="p-4">
            <SkeletonRows rows={5} />
          </Card>
        ) : (
          <>
            <Card className="space-y-4 p-4 sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-[16px] font-bold text-slate-900">Two-factor authentication</h2>
                    <StatusBadge status={mfa.enabled ? "Enabled" : "Not set up"} tone={mfa.enabled ? "good" : "waiting"} />
                  </div>
                  <p className="text-sm text-slate-600">
                    Use an authenticator app (Google Authenticator, Microsoft Authenticator, Authy) for 6-digit sign-in codes.
                    {mfa.enabled ? ` ${mfa.recoveryCodesRemaining} one-time recovery code(s) remaining.` : ""}
                  </p>
                </div>
                <Button variant={mfa.enabled ? "secondary" : "primary"} onClick={startEnrol} disabled={mfaBusy}>
                  {mfa.enabled ? "Reset authenticator" : "Set up authenticator"}
                </Button>
              </div>

              {enrol && (
                <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4">
                  <p className="text-sm font-medium text-slate-900">
                    Add this secret key to your authenticator app, then enter the 6-digit code it shows:
                  </p>
                  <p className="break-all rounded-lg bg-white px-3 py-2 font-mono text-sm text-slate-900 ring-1 ring-slate-200">
                    {enrol.secret}
                  </p>
                  <FormField label="6-digit verification code" htmlFor="mfa-confirm-code">
                    <div className="flex flex-wrap gap-2">
                      <input
                        id="mfa-confirm-code"
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        value={code}
                        onChange={(e) => setCode(e.target.value)}
                        placeholder="123456"
                        className="w-40 rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-sm text-slate-900 focus:border-psu-600 focus:outline-none focus:ring-2 focus:ring-psu-600/20"
                      />
                      <Button variant="primary" onClick={confirmEnrol} disabled={mfaBusy || code.trim().length < 6}>
                        Confirm &amp; enable
                      </Button>
                    </div>
                  </FormField>
                </div>
              )}

              {recoveryCodes && (
                <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-4">
                  <p className="text-sm font-semibold text-amber-950">
                    Save these 10 one-time recovery codes now — they will not be shown again:
                  </p>
                  <ul className="grid grid-cols-2 gap-1.5 font-mono text-sm text-slate-900 sm:grid-cols-5">
                    {recoveryCodes.map((rc) => (
                      <li key={rc} className="rounded bg-white px-2.5 py-1 text-center ring-1 ring-amber-200">
                        {rc}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {mfaError && <FormError message={mfaError} />}
            </Card>

            <Card className="overflow-hidden">
              <div className="border-b border-slate-100 px-4 py-3">
                <h2 className="text-[16px] font-bold text-slate-900">Active sessions</h2>
              </div>
              <ul className="divide-y divide-slate-100" aria-label="Active sessions">
                {sessions.map((s) => (
                  <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                    <div className="min-w-0 space-y-0.5">
                      <p className="flex flex-wrap items-center gap-2 font-semibold text-slate-900">
                        {s.device || "Browser"}
                        {s.current && <StatusBadge status="This device" tone="info" />}
                      </p>
                      <p className="text-xs text-slate-600">
                        IP {s.ip || "unknown"} · Last active {formatManila(s.last_seen_at)} · Signed in {formatManila(s.created_at)}
                      </p>
                    </div>
                    <Button variant="secondary" onClick={() => revokeSession(s.id)}>
                      Sign out
                    </Button>
                  </li>
                ))}
              </ul>
            </Card>

            <Card className="space-y-3 p-4 sm:p-5">
              <h2 className="text-[16px] font-bold text-slate-900">Administrator IP allow-list</h2>
              <p className="text-sm text-slate-600">
                Optional. Enter one IP address or IPv4 CIDR per line (for example, <code className="text-xs">203.0.113.10</code> or <code className="text-xs">10.0.0.0/8</code>). Leave empty to allow administrator sign-in from any network.
              </p>
              <FormField label="Allowed IPs / CIDRs" htmlFor="ip-allowlist">
                <textarea
                  id="ip-allowlist"
                  rows={3}
                  value={allowlistText}
                  onChange={(e) => {
                    setAllowlistText(e.target.value);
                    if (ipError) setIpError("");
                  }}
                  placeholder="Leave empty to allow any IP"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm text-slate-900 focus:border-psu-600 focus:outline-none focus:ring-2 focus:ring-psu-600/20"
                />
              </FormField>
              {ipError && <FormError message={ipError} />}
              <div>
                <Button variant="primary" onClick={saveAllowlist} disabled={ipBusy}>
                  {ipBusy ? "Saving…" : "Save allow-list"}
                </Button>
              </div>
            </Card>
          </>
        )}
      </div>
    </AdminLayout>
  );
}
