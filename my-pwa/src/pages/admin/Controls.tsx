import { useEffect, useState } from "react";
import { Button, Card, ConfirmDialog, ErrorNotice, FormError, FormField, SkeletonRows, StatusBadge } from "../../components/ui";
import AdminLayout from "../../layouts/AdminLayout";
import { errorText, toast } from "../../lib/toast";
import { adminRequest } from "./request";

/*
|--------------------------------------------------------------------------
| SYSTEM CONTROLS: READ-ONLY MODE & KILL SWITCHES (Plan D, Task 2)
|--------------------------------------------------------------------------
|
| Lets the System Administrator put INTERNet into read-only maintenance mode
| or pause individual write modules (time-in, journals, uploads, announcements,
| templates, imports) with a required audited reason. This screen stays
| writable even while read-only mode is on.
|
*/

type FlagItem = {
  key: string;
  label: string;
  description: string;
  enabled: boolean;
  reason: string;
  updated_by: string | null;
  updated_at: string;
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

export default function AdminControls() {
  const [flags, setFlags] = useState<FlagItem[] | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  const [pending, setPending] = useState<{ flag: FlagItem; nextEnabled: boolean } | null>(null);
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    adminRequest<{ flags: FlagItem[] }>("/api/admin/flags")
      .then((data) => {
        if (!live) return;
        setFlags(data.flags);
        setError("");
      })
      .catch((loadError) => {
        if (!live) return;
        setError(errorText(loadError, "System controls could not be loaded."));
      });
    return () => {
      live = false;
    };
  }, [reload]);

  const askToggle = (flag: FlagItem) => {
    setPending({ flag, nextEnabled: !flag.enabled });
    setReason("");
    setReasonError("");
  };

  const confirmToggle = async () => {
    if (!pending) return;
    const trimmed = reason.trim();
    if (trimmed.length < 3 || trimmed.length > 300) {
      setReasonError("Write a short reason (3 to 300 characters).");
      return;
    }
    setSaving(true);
    setReasonError("");
    try {
      const data = await adminRequest<{ flag: FlagItem }>(`/api/admin/flags/${encodeURIComponent(pending.flag.key)}`, {
        method: "PUT",
        body: { enabled: pending.nextEnabled, reason: trimmed },
      });
      setFlags((prev) => (prev ? prev.map((f) => (f.key === data.flag.key ? data.flag : f)) : prev));
      toast.success(
        pending.nextEnabled
          ? `${pending.flag.label} turned on.`
          : `${pending.flag.label} turned off.`
      );
      setPending(null);
      setReason("");
    } catch (saveError) {
      setReasonError(errorText(saveError, "Could not update the control."));
    } finally {
      setSaving(false);
    }
  };

  const readOnlyFlag = flags?.find((f) => f.key === "read_only") ?? null;
  const killFlags = flags?.filter((f) => f.key !== "read_only") ?? [];

  return (
    <AdminLayout title="Controls">
      <div className="max-w-4xl space-y-5">
        <p className="max-w-[65ch] text-sm text-slate-600">
          Turn on read-only mode during maintenance or pause one module if something misbehaves. Every change requires a reason and is recorded in the audit log. Offline trainee steps stay queued on their phone until you resume.
        </p>

        {error ? (
          <ErrorNotice message={error} onRetry={() => setReload((n) => n + 1)} />
        ) : !flags ? (
          <Card className="p-4">
            <SkeletonRows rows={5} />
          </Card>
        ) : (
          <>
            {readOnlyFlag && (
              <Card className="p-4 sm:p-5">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="min-w-0 flex-1 basis-60 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-[16px] font-bold text-slate-900">{readOnlyFlag.label}</h2>
                      <StatusBadge
                        status={readOnlyFlag.enabled ? "Read-only ON" : "Normal"}
                        tone={readOnlyFlag.enabled ? "bad" : "good"}
                      />
                    </div>
                    <p className="text-sm text-slate-600">{readOnlyFlag.description}</p>
                    {readOnlyFlag.updated_by && (
                      <p className="text-xs text-slate-500">
                        Last changed by {readOnlyFlag.updated_by} on {formatManila(readOnlyFlag.updated_at)}
                        {readOnlyFlag.reason ? ` — "${readOnlyFlag.reason}"` : ""}
                      </p>
                    )}
                  </div>
                  <Button
                    variant={readOnlyFlag.enabled ? "primary" : "danger"}
                    onClick={() => askToggle(readOnlyFlag)}
                  >
                    {readOnlyFlag.enabled ? "Turn off read-only" : "Turn on read-only"}
                  </Button>
                </div>
              </Card>
            )}

            <Card className="overflow-hidden">
              <div className="border-b border-slate-100 px-4 py-3">
                <h2 className="text-[16px] font-bold text-slate-900">Module pause switches</h2>
              </div>
              <ul className="divide-y divide-slate-100" aria-label="Module pause switches">
                {killFlags.map((flag) => (
                  <li key={flag.key} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3.5">
                    <div className="min-w-0 flex-1 basis-60 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-slate-900">{flag.label}</span>
                        <StatusBadge
                          status={flag.enabled ? "Paused" : "Running"}
                          tone={flag.enabled ? "waiting" : "good"}
                        />
                      </div>
                      <p className="text-sm text-slate-600">{flag.description}</p>
                      {flag.updated_by && (
                        <p className="text-xs text-slate-500">
                          Last changed by {flag.updated_by} on {formatManila(flag.updated_at)}
                          {flag.reason ? ` — "${flag.reason}"` : ""}
                        </p>
                      )}
                    </div>
                    <Button
                      variant={flag.enabled ? "primary" : "secondary"}
                      onClick={() => askToggle(flag)}
                    >
                      {flag.enabled ? "Resume" : "Pause"}
                    </Button>
                  </li>
                ))}
              </ul>
            </Card>
          </>
        )}
      </div>

      <ConfirmDialog
        open={pending !== null}
        title={
          pending
            ? `${pending.nextEnabled ? "Turn on" : "Turn off"} ${pending.flag.label}?`
            : ""
        }
        message={
          pending
            ? pending.nextEnabled
              ? "Writes to this area will answer 503 until you turn it back off. Reads stay open."
              : "Writes will be accepted again immediately."
            : ""
        }
        confirmLabel={pending?.nextEnabled ? "Turn on" : "Turn off"}
        tone={pending?.nextEnabled ? "danger" : "primary"}
        busy={saving}
        onCancel={() => {
          if (!saving) setPending(null);
        }}
        onConfirm={confirmToggle}
      >
        <div className="mt-3 space-y-2">
          <FormField label="Reason" htmlFor="flag-reason">
            <input
              id="flag-reason"
              type="text"
              required
              maxLength={300}
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
                if (reasonError) setReasonError("");
              }}
              placeholder="e.g. Scheduled database maintenance"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-psu-600 focus:outline-none focus:ring-2 focus:ring-psu-600/20"
            />
          </FormField>
          {reasonError && <FormError message={reasonError} />}
        </div>
      </ConfirmDialog>
    </AdminLayout>
  );
}
