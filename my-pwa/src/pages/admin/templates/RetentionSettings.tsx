import { useEffect, useState } from "react";
import { Callout } from "../../../components/display";
import { Button, Card, ErrorNotice, FormError, FormField, Modal, SkeletonRows, StatusBadge } from "../../../components/ui";
import AdminLayout from "../../../layouts/AdminLayout";
import { toast } from "../../../lib/toast";
import { Section } from "./DiffView";
import { plainError, templatesCall } from "./api";

/*
|--------------------------------------------------------------------------
| FORM RETENTION (Plan A, Task 9; design A §7)
|--------------------------------------------------------------------------
|
| How long an old version's file stays on the server after a newer version
| replaces it (template_retention_days: 7 to 365, 30 by default), a form's
| own number where it needs one, and the legal hold that keeps every old
| version of a form. A shorter time, or lifting a hold, needs a reason;
| every change is in the audit log, and the deletion dates of archived
| versions follow the new rule at once.
|
*/

type Settings = {
  retention_days: number;
  retention_limits: { min: number; max: number };
  backup_configured: boolean;
  templates: { code: string; title: string; retention_days: number | null; legal_hold: boolean }[];
};

/** "30 days" said plainly. */
const days = (n: number) => (n === 1 ? "1 day" : `${n} days`);

function FormRule({ form, fallback, limits, onClose, onDone }: { form: Settings["templates"][number]; fallback: number; limits: Settings["retention_limits"]; onClose: () => void; onDone: () => void }) {
  const [own, setOwn] = useState(form.retention_days === null ? "" : String(form.retention_days));
  const [hold, setHold] = useState(form.legal_hold);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const before = form.retention_days ?? fallback;
  const number = own.trim() === "" ? null : Number(own);
  const after = number ?? fallback;
  const validNumber = number === null || (Number.isInteger(number) && number >= limits.min && number <= limits.max);
  const needsReason = (validNumber && after < before) || (form.legal_hold && !hold);
  const valid = validNumber && (!needsReason || reason.trim().length >= 10);

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      await templatesCall("admin", `/api/templates/${encodeURIComponent(form.code)}/settings`, {
        method: "PUT",
        body: { retention_days: number, legal_hold: hold, ...(reason.trim() ? { reason: reason.trim() } : {}) },
      });
      toast.success(`${form.code}: saved.`);
      onDone();
    } catch (saveError) {
      setError(plainError(saveError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      locked={busy}
      title={`Retention of ${form.code}`}
      description={form.title}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button busy={busy} disabled={!valid} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <FormField label="Days to keep an old version" htmlFor="form-days" optional hint={`Empty: the default, ${days(fallback)}. From ${limits.min} to ${limits.max}.`}>
          <input id="form-days" className="field max-w-32" inputMode="numeric" value={own} onChange={(e) => setOwn(e.target.value)} aria-invalid={!validNumber || undefined} />
        </FormField>
        <label className="flex min-h-11 items-start gap-2 text-sm text-slate-800">
          <input type="checkbox" className="mt-1" checked={hold} onChange={(e) => setHold(e.target.checked)} />
          <span>
            Legal hold: keep every old version of this form, whatever the number of days
          </span>
        </label>
        {needsReason && (
          <FormField label="Reason" htmlFor="form-reason" hint="Needed to keep files for less time or to lift a hold. At least 10 characters.">
            <textarea id="form-reason" className="field min-h-16" value={reason} onChange={(e) => setReason(e.target.value)} />
          </FormField>
        )}
        <FormError message={error} />
      </div>
    </Modal>
  );
}

export default function AdminFormRetention() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const [saveError, setSaveError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    templatesCall<Settings>("admin", "/api/templates/settings", { signal: controller.signal })
      .then((data) => {
        setSettings(data);
        setValue(String(data.retention_days));
        setError("");
      })
      .catch((loadError) => {
        if (!controller.signal.aborted) setError(plainError(loadError, "The retention settings could not be loaded."));
      });
    return () => controller.abort();
  }, [reload]);

  if (error) {
    return (
      <AdminLayout title="Form retention">
        <ErrorNotice message={error} onRetry={() => setReload((n) => n + 1)} />
      </AdminLayout>
    );
  }

  const limits = settings?.retention_limits ?? { min: 7, max: 365 };
  const number = Number(value);
  const valid = Number.isInteger(number) && number >= limits.min && number <= limits.max;
  const shorter = settings !== null && valid && number < settings.retention_days;
  const changed = settings !== null && valid && number !== settings.retention_days;
  const shown = valid ? number : (settings?.retention_days ?? 30);

  const save = async () => {
    setBusy(true);
    setSaveError("");
    try {
      await templatesCall("admin", "/api/templates/settings", { method: "PUT", body: { retention_days: number, ...(reason.trim() ? { reason: reason.trim() } : {}) } });
      toast.success(`Old versions are now kept for ${days(number)}.`);
      setReason("");
      setReload((n) => n + 1);
    } catch (failure) {
      setSaveError(plainError(failure));
    } finally {
      setBusy(false);
    }
  };

  const form = settings?.templates.find((t) => t.code === editing) ?? null;

  return (
    <AdminLayout title="Form retention">
      <div className="max-w-4xl space-y-4">
        {!settings ? (
          <Card className="p-4">
            <SkeletonRows rows={4} />
          </Card>
        ) : (
          <>
            <Section title="Old versions">
              <form
                className="max-w-xl space-y-4"
                noValidate
                onSubmit={(event) => {
                  event.preventDefault();
                  if (changed && (!shorter || reason.trim().length >= 10)) void save();
                }}
              >
                <p className="text-[15px] text-slate-900">
                  An old version of a form is kept for {days(shown)} after a newer version replaces it. Then its file is deleted from the server; its backup copy stays, and it can be restored from Form backups.
                </p>
                {!settings.backup_configured && (
                  <Callout icon="alert" tone="warning">
                    No backup store is set up on this server, so no file is deleted until one is.
                  </Callout>
                )}
                <FormField label="Days to keep an old version" htmlFor="retention-days" hint={`From ${limits.min} to ${limits.max}. The default is 30.`}>
                  <input id="retention-days" className="field max-w-32" inputMode="numeric" value={value} onChange={(e) => setValue(e.target.value)} aria-invalid={!valid || undefined} />
                </FormField>
                {shorter && (
                  <FormField label="Reason" htmlFor="retention-reason" hint="Needed to keep files for less time: old versions already archived are deleted sooner. At least 10 characters.">
                    <textarea id="retention-reason" className="field min-h-16" value={reason} onChange={(e) => setReason(e.target.value)} />
                  </FormField>
                )}
                <FormError message={saveError} />
                <Button type="submit" busy={busy} disabled={!changed || (shorter && reason.trim().length < 10)}>
                  Save
                </Button>
              </form>
            </Section>
            <Section title="Forms with their own rule">
              <ul className="divide-y divide-slate-100" aria-label="Forms">
                {settings.templates.map((t) => (
                  <li key={t.code} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                    <span className="min-w-0">
                      <span className="block font-medium text-slate-900">{t.code}</span>
                      <span className="block text-sm text-slate-600">
                        {t.retention_days === null ? `The default (${days(settings.retention_days)})` : days(t.retention_days)}
                      </span>
                    </span>
                    <span className="flex items-center gap-2">
                      {t.legal_hold && <StatusBadge status="Legal hold" tone="info" />}
                      <Button size="sm" variant="secondary" onClick={() => setEditing(t.code)} aria-label={`Change the retention of ${t.code}`}>
                        Change
                      </Button>
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          </>
        )}
      </div>
      {form && settings && (
        <FormRule
          form={form}
          fallback={settings.retention_days}
          limits={limits}
          onClose={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            setReload((n) => n + 1);
          }}
        />
      )}
    </AdminLayout>
  );
}
