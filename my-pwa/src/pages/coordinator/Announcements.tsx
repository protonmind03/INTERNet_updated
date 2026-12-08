import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  EmptyState,
  ErrorNotice,
  FormError,
  FormField,
  SkeletonRows,
  StatusBadge,
} from "../../components/ui";
import CoordinatorLayout from "../../layouts/CoordinatorLayout";
import { formatDateTime } from "../../lib/format";
import { errorText, toast } from "../../lib/toast";
import type { Clause, FilterSpec } from "../../lib/useQueryFilter";
import { coordinatorRequest } from "./request";

type RegistryKind = "trainees" | "supervisors";

type AnnouncementPreset = {
  id: string;
  label: string;
  registry: RegistryKind;
  spec: FilterSpec;
};

type PreviewResult = {
  registry: RegistryKind;
  total: number;
  sample: Array<{ id: string; name: string }>;
  previewToken: string;
  description: string;
  requiresConfirmCount: boolean;
};

type Announcement = {
  id: number;
  title: string;
  message: string;
  audience: string;
  company: string | null;
  recipients: number;
  read_count?: number;
  created_at: string;
};

type UnreadResult = {
  total: number;
  readCount: number;
  unreadCount: number;
  unread: Array<{ kind: string; id: string; name: string }>;
};

export default function CoordinatorAnnouncements() {
  const [history, setHistory] = useState<Announcement[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const [presets, setPresets] = useState<AnnouncementPreset[]>([]);
  const [registry, setRegistry] = useState<RegistryKind>("trainees");
  const [selectedPresetId, setSelectedPresetId] = useState<string>("all");
  const [searchText, setSearchText] = useState("");
  const [excludeCompleted, setExcludeCompleted] = useState(false);

  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [showSample, setShowSample] = useState(false);

  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [channels, setChannels] = useState<string[]>(["inapp"]);
  const [scheduledFor, setScheduledFor] = useState("");
  const [typedConfirmCount, setTypedConfirmCount] = useState("");

  const [withdrawing, setWithdrawing] = useState<Announcement | null>(null);
  const [withdrawBusy, setWithdrawBusy] = useState(false);
  const [unreadMap, setUnreadMap] = useState<Record<number, UnreadResult | "loading">>({});

  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await coordinatorRequest<{ announcements: Announcement[] }>(
        "/api/coordinator/announcements"
      );
      setHistory(data.announcements || []);
      setLoadError("");
    } catch (requestError) {
      setLoadError(errorText(requestError, "Could not load past announcements."));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void Promise.resolve().then(load);
    coordinatorRequest<{ presets: AnnouncementPreset[] }>("/api/announcements/presets")
      .then((data) => setPresets(data.presets || []))
      .catch(() => undefined);
  }, [load]);

  const registryPresets = useMemo(
    () => presets.filter((p) => p.registry === registry),
    [presets, registry]
  );

  const buildCurrentSpec = useCallback((): FilterSpec => {
    const preset = registryPresets.find((p) => p.id === selectedPresetId);
    const all: Clause[] = preset ? [...preset.spec.all] : [];
    const not: Clause[] = preset ? [...preset.spec.not] : [];
    const trimmed = searchText.trim();
    if (trimmed) {
      all.push({ dim: "q", op: "text", values: [trimmed] });
    }
    if (registry === "trainees" && excludeCompleted) {
      not.push({ dim: "hours_band", op: "in", values: ["100"] });
    }
    return { all, any: [], not };
  }, [registryPresets, selectedPresetId, searchText, registry, excludeCompleted]);

  const runPreview = async (): Promise<PreviewResult | null> => {
    setPreviewBusy(true);
    setError("");
    try {
      const data = await coordinatorRequest<PreviewResult>("/api/announcements/preview", {
        method: "POST",
        body: { registry, spec: buildCurrentSpec() },
      });
      setPreview(data);
      return data;
    } catch (err) {
      setError(errorText(err, "Could not preview the audience."));
      return null;
    } finally {
      setPreviewBusy(false);
    }
  };

  const toggleChannel = (ch: string) => {
    setChannels((prev) => {
      if (prev.includes(ch)) {
        const next = prev.filter((c) => c !== ch);
        return next.length > 0 ? next : ["inapp"];
      }
      return [...prev, ch];
    });
  };

  const review = async (event: React.FormEvent) => {
    event.preventDefault();
    if (title.trim().length < 3) return setError("Give the announcement a title.");
    if (message.trim().length < 5) return setError("Write the announcement.");
    setError("");
    const latest = await runPreview();
    if (!latest) return;
    if (latest.total === 0) {
      setError("Nobody matches this audience. Adjust the filters and preview again.");
      return;
    }
    setTypedConfirmCount("");
    setConfirming(true);
  };

  const send = async () => {
    if (!preview) return;
    if (preview.requiresConfirmCount && Number(typedConfirmCount) !== preview.total) {
      setError(`Type ${preview.total} to confirm sending to more than 50 recipients.`);
      return;
    }
    setSending(true);
    try {
      const data = await coordinatorRequest<{ message: string }>("/api/announcements", {
        method: "POST",
        body: {
          previewToken: preview.previewToken,
          title: title.trim(),
          body: message.trim(),
          channels,
          scheduledFor: scheduledFor ? new Date(scheduledFor).toISOString() : undefined,
          confirmCount: preview.requiresConfirmCount ? Number(typedConfirmCount) : undefined,
        },
      });
      toast.success(data.message);
      setTitle("");
      setMessage("");
      setScheduledFor("");
      setPreview(null);
      setConfirming(false);
      await load();
    } catch (sendError) {
      setConfirming(false);
      setError(errorText(sendError, "The announcement could not be sent."));
    } finally {
      setSending(false);
    }
  };

  const withdraw = async () => {
    if (!withdrawing) return;
    setWithdrawBusy(true);
    try {
      await coordinatorRequest(`/api/coordinator/announcements/${withdrawing.id}`, {
        method: "DELETE",
      });
      toast.success("Announcement withdrawn. It was removed from everyone's notifications.");
      setWithdrawing(null);
      await load();
    } catch (withdrawError) {
      toast.error(errorText(withdrawError, "The announcement could not be withdrawn."));
    } finally {
      setWithdrawBusy(false);
    }
  };

  const toggleUnread = async (id: number) => {
    if (unreadMap[id]) {
      setUnreadMap((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      return;
    }
    setUnreadMap((prev) => ({ ...prev, [id]: "loading" }));
    try {
      const data = await coordinatorRequest<UnreadResult>(`/api/announcements/${id}/unread`);
      setUnreadMap((prev) => ({ ...prev, [id]: data }));
    } catch {
      setUnreadMap((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      toast.error("Could not load unread recipients.");
    }
  };

  const confirmDisabled =
    sending || (Boolean(preview?.requiresConfirmCount) && Number(typedConfirmCount) !== preview?.total);

  return (
    <CoordinatorLayout
      title="Announcements"
      subtitle="Build an exact audience, preview every recipient before sending, and track who has read it."
    >
      <div className="grid items-start gap-6 lg:grid-cols-5">
        <Card className="lg:col-span-2">
          <form onSubmit={(e) => void review(e)} className="space-y-4 p-4 sm:p-5" noValidate>
            <h2 className="text-[16px] font-bold text-slate-900">New announcement</h2>

            {/* Audience registry toggle */}
            <div>
              <span className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-slate-500">
                Audience group
              </span>
              <div className="grid grid-cols-2 gap-2">
                {(["trainees", "supervisors"] as const).map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    aria-pressed={registry === kind}
                    onClick={() => {
                      setRegistry(kind);
                      setSelectedPresetId("all");
                      setPreview(null);
                    }}
                    className={`min-h-11 rounded-xl border px-3 text-sm font-semibold capitalize transition-colors ${
                      registry === kind
                        ? "border-psu-700 bg-psu-700 text-white"
                        : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                    }`}
                  >
                    {kind}
                  </button>
                ))}
              </div>
            </div>

            {/* C5 Audience preset selector */}
            <FormField label="Audience preset" htmlFor="announcement-preset">
              <select
                id="announcement-preset"
                value={selectedPresetId}
                onChange={(e) => {
                  setSelectedPresetId(e.target.value);
                  setPreview(null);
                }}
                className="field"
              >
                <option value="all">
                  {registry === "trainees" ? "All trainees in my scope" : "All supervisors in my scope"}
                </option>
                {registryPresets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </FormField>

            <FormField
              label={registry === "trainees" ? "Narrow by name, student ID, or email" : "Narrow by name or email"}
              htmlFor="announcement-search"
              optional
            >
              <input
                id="announcement-search"
                type="search"
                value={searchText}
                onChange={(e) => {
                  setSearchText(e.target.value);
                  setPreview(null);
                }}
                placeholder="Optional search filter…"
                className="field"
              />
            </FormField>

            {registry === "trainees" && (
              <label className="flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-slate-700">
                <input
                  type="checkbox"
                  checked={excludeCompleted}
                  onChange={(e) => {
                    setExcludeCompleted(e.target.checked);
                    setPreview(null);
                  }}
                  className="h-4 w-4 rounded border-slate-300 text-psu-700 focus:ring-psu-600"
                />
                Exclude trainees who already completed OJT (100%)
              </label>
            )}

            {/* Preview bar */}
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm">
                  {preview ? (
                    <span className="font-semibold text-psu-800">
                      {preview.total.toLocaleString()} {preview.total === 1 ? "recipient" : "recipients"} matched
                    </span>
                  ) : (
                    <span className="text-slate-600">Preview who will receive this</span>
                  )}
                </div>
                <button
                  type="button"
                  disabled={previewBusy}
                  onClick={() => void runPreview()}
                  className="min-h-10 rounded-lg border border-psu-300 bg-white px-3 text-xs font-semibold text-psu-800 hover:bg-psu-50 disabled:opacity-50"
                >
                  {previewBusy ? "Checking…" : "Preview audience"}
                </button>
              </div>
              {preview && preview.sample.length > 0 && (
                <div className="mt-2">
                  <button
                    type="button"
                    onClick={() => setShowSample((v) => !v)}
                    className="text-xs font-semibold text-psu-700 hover:underline"
                  >
                    {showSample
                      ? "Hide recipient list"
                      : `Show first ${preview.sample.length} recipients`}
                  </button>
                  {showSample && (
                    <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto rounded-lg border border-slate-200 bg-white p-2 text-xs text-slate-700">
                      {preview.sample.map((r) => (
                        <li key={r.id} className="flex justify-between gap-2">
                          <span className="truncate font-medium">{r.name}</span>
                          <span className="shrink-0 font-mono text-slate-400">{r.id}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>

            <FormField label="Title" htmlFor="announcement-title">
              <input
                id="announcement-title"
                type="text"
                maxLength={120}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="For example, Mid-term reports due Friday"
                className="field"
              />
            </FormField>

            <FormField label="Message" htmlFor="announcement-message">
              <textarea
                id="announcement-message"
                rows={5}
                maxLength={2000}
                value={message}
                onChange={(event) => setMessage(event.target.value)}
                className="field resize-none"
              />
              <p className="mt-1 text-right text-xs text-slate-500">{message.length} / 2000</p>
            </FormField>

            {/* Channels + schedule */}
            <div>
              <span className="mb-1.5 block text-xs font-semibold text-slate-600">Delivery channels</span>
              <div className="flex flex-wrap gap-3">
                {[
                  { id: "inapp", label: "In-app" },
                  { id: "push", label: "Push" },
                  { id: "email", label: "Email" },
                ].map((ch) => (
                  <label key={ch.id} className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 text-sm text-slate-700">
                    <input
                      type="checkbox"
                      checked={channels.includes(ch.id)}
                      onChange={() => toggleChannel(ch.id)}
                      className="h-4 w-4 rounded border-slate-300 text-psu-700"
                    />
                    {ch.label}
                  </label>
                ))}
              </div>
            </div>

            <FormField label="Schedule for later" htmlFor="announcement-schedule" optional>
              <input
                id="announcement-schedule"
                type="datetime-local"
                value={scheduledFor}
                onChange={(e) => setScheduledFor(e.target.value)}
                className="field"
              />
            </FormField>

            <FormError message={error} />

            <Button type="submit" disabled={previewBusy}>
              Review and send
            </Button>
          </form>
        </Card>

        <Card className="lg:col-span-3">
          <CardHeader icon="megaphone" title="Sent announcements" description="Newest first · recipients frozen at send" />
          <div className="mt-3">
            {loadError && (
              <div className="px-4 pb-3 sm:px-5">
                <ErrorNotice message={loadError} onRetry={() => void load()} />
              </div>
            )}
            {loading ? (
              <SkeletonRows rows={3} />
            ) : history.length === 0 ? (
              <EmptyState
                icon="megaphone"
                title="Nothing sent yet"
                description="Announcements you send are kept here as a record."
              />
            ) : (
              <ul className="divide-y divide-slate-100 border-t border-slate-100">
                {history.map((item) => {
                  const unreadState = unreadMap[item.id];
                  return (
                    <li key={item.id} className="px-4 py-4 sm:px-5">
                      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
                        <p className="text-sm font-semibold text-slate-900">{item.title}</p>
                        <StatusBadge status={item.audience} tone="info" />
                      </div>
                      <p className="mt-1 whitespace-pre-line text-sm text-slate-700">{item.message}</p>
                      <p className="mt-2 text-xs text-slate-500">
                        {formatDateTime(item.created_at)} · sent to {item.recipients}{" "}
                        {item.recipients === 1 ? "person" : "people"}
                        {item.read_count !== undefined && ` · seen by ${item.read_count}`}
                        {item.company && ` at ${item.company}`}
                      </p>
                      <div className="mt-2 flex flex-wrap items-center gap-4">
                        <button
                          type="button"
                          onClick={() => void toggleUnread(item.id)}
                          className="text-xs font-semibold text-psu-700 hover:underline"
                        >
                          {unreadState ? "Hide unread list" : "Unread recipients"}
                        </button>
                        <button
                          type="button"
                          onClick={() => setWithdrawing(item)}
                          className="text-xs font-medium text-red-600 hover:underline"
                        >
                          Withdraw
                        </button>
                      </div>
                      {unreadState === "loading" && (
                        <p className="mt-2 text-xs text-slate-500">Loading unread recipients…</p>
                      )}
                      {unreadState && unreadState !== "loading" && (
                        <div className="mt-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs">
                          <p className="font-semibold text-slate-700">
                            {unreadState.unreadCount} of {unreadState.total} have not read this yet
                          </p>
                          {unreadState.unread.length > 0 && (
                            <ul className="mt-1.5 max-h-32 space-y-0.5 overflow-y-auto text-slate-600">
                              {unreadState.unread.slice(0, 50).map((u) => (
                                <li key={`${u.kind}:${u.id}`}>
                                  {u.name} <span className="font-mono text-slate-400">({u.id})</span>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </Card>
      </div>

      <ConfirmDialog
        open={confirming}
        title="Send this announcement?"
        message={
          preview
            ? `This freezes and sends to ${preview.total.toLocaleString()} ${
                preview.total === 1 ? "person" : "people"
              }. Later joiners will not see this message.`
            : undefined
        }
        confirmLabel={scheduledFor ? "Schedule" : "Send"}
        busy={confirmDisabled}
        onConfirm={() => void send()}
        onCancel={() => setConfirming(false)}
      >
        <div className="space-y-3">
          <div className="rounded-lg bg-slate-50 px-3.5 py-3">
            <p className="text-sm font-semibold text-slate-900">{title.trim()}</p>
            <p className="mt-1 line-clamp-6 whitespace-pre-line text-sm text-slate-700">{message.trim()}</p>
          </div>
          {preview?.requiresConfirmCount && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
              <label htmlFor="confirm-recipient-count" className="block text-xs font-semibold text-amber-900">
                More than 50 recipients ({preview.total}). Type {preview.total} to confirm:
              </label>
              <input
                id="confirm-recipient-count"
                type="number"
                value={typedConfirmCount}
                onChange={(e) => setTypedConfirmCount(e.target.value)}
                placeholder={String(preview.total)}
                className="field mt-1.5"
              />
            </div>
          )}
        </div>
      </ConfirmDialog>

      <ConfirmDialog
        open={withdrawing !== null}
        title="Withdraw this announcement?"
        message={
          withdrawing
            ? `"${withdrawing.title}" will be removed from this list and from the notifications of everyone it was sent to.`
            : undefined
        }
        confirmLabel="Withdraw"
        cancelLabel="Keep it"
        tone="danger"
        busy={withdrawBusy}
        onConfirm={() => void withdraw()}
        onCancel={() => setWithdrawing(null)}
      />
    </CoordinatorLayout>
  );
}
