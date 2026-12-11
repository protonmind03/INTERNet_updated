import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { API_URL, withRoleAuth } from "../lib/api";
import type { SessionRole } from "../lib/session";
import { errorText, toast } from "../lib/toast";
import { EMPTY_FILTER_SPEC, encodeSpec, type FilterSpec } from "../lib/useQueryFilter";
import Icon from "./Icon";
import { Button, FormError } from "./ui";

export type ComposerMode = "individual" | "group";
type GroupRegistry = "trainees" | "supervisors" | "coordinators";

type QuickContact = {
  role: SessionRole;
  id: string;
  name: string;
  subtitle: string;
  badge: string;
};

type TeamOption = { id: number; name: string; member_count: number };
type SectionOption = { block_id: number; label: string; subject_code: string | null; student_count: number };
type PresetOption = { id: string; label: string; registry: GroupRegistry; spec: FilterSpec };
type SavedViewOption = { id: number; name: string; registry: GroupRegistry; spec: FilterSpec };
type DimOption = { id: string; label: string; count: number };

type OptionsResponse = {
  role: "student" | "supervisor" | "instructor" | "coordinator" | "director";
  can_group: boolean;
  registries: GroupRegistry[];
  quick_contacts: QuickContact[];
  teams: TeamOption[];
  sections: SectionOption[];
  presets: PresetOption[];
  saved_views: SavedViewOption[];
};

type GroupPreviewResponse = {
  registry: GroupRegistry;
  total: number;
  tier: "small" | "medium" | "large";
  requiresConfirmCount: boolean;
  description: string;
  sample: Array<{ role: SessionRole; id: string; name: string; subtitle?: string }>;
  previewToken: string;
};

const REGISTRY_LABELS: Record<GroupRegistry, string> = {
  trainees: "Trainees",
  supervisors: "Supervisors",
  coordinators: "Coordinators",
};

export default function NewMessageModal({
  role,
  initialMode,
  onClose,
}: {
  role: SessionRole;
  initialMode: ComposerMode;
  onClose: () => void;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);

  const [mode, setMode] = useState<ComposerMode>(role === "student" ? "individual" : initialMode);
  const [options, setOptions] = useState<OptionsResponse | null>(null);
  const [loadingOptions, setLoadingOptions] = useState(true);
  const [search, setSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState<string>("all");
  const [selectedContact, setSelectedContact] = useState<QuickContact | null>(null);

  // Group filter state
  const [registry, setRegistry] = useState<GroupRegistry>("trainees");
  const [spec, setSpec] = useState<FilterSpec>(EMPTY_FILTER_SPEC);
  const [selectedTeamId, setSelectedTeamId] = useState<number | null>(null);
  const [selectedBlockId, setSelectedBlockId] = useState<number | null>(null);
  const [excludeIds, setExcludeIds] = useState<string[]>([]);
  const [dimOptions, setDimOptions] = useState<Record<string, DimOption[]>>({});
  const [preview, setPreview] = useState<GroupPreviewResponse | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [showSample, setShowSample] = useState(false);
  const [confirmCount, setConfirmCount] = useState("");

  // Compose state
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);

  // Inert background & Escape key
  useEffect(() => {
    const root = document.getElementById("root");
    root?.setAttribute("inert", "");
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      root?.removeAttribute("inert");
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  // Fetch role-aware recipient directory (debounced with search)
  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(async () => {
      setLoadingOptions(true);
      try {
        const qs = search.trim() ? `?q=${encodeURIComponent(search.trim())}` : "";
        const res = await fetch(`${API_URL}/api/messages/recipients/options${qs}`, withRoleAuth(role));
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.message || "Could not load recipients.");
        if (active) setOptions(data as OptionsResponse);
      } catch (err) {
        if (active) setError(errorText(err, "Could not load recipients."));
      } finally {
        if (active) setLoadingOptions(false);
      }
    }, search ? 200 : 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [role, search]);

  // Load filter dropdown options from unified /api/q/:registry/options for coordinator/director/supervisor
  useEffect(() => {
    if (mode !== "group" || !options?.can_group || registry === "coordinators") return;
    const dims =
      registry === "trainees"
        ? options.role === "director"
          ? ["campus_id", "college_id", "program_id", "block_id", "company_id", "deployment_status", "hours_band"]
          : options.role === "coordinator"
            ? ["college_id", "program_id", "block_id", "company_id", "deployment_status", "hours_band"]
            : ["program_id", "deployment_status", "hours_band"]
        : ["company_id", "verification_status"];

    let active = true;
    const fParam = encodeSpec(EMPTY_FILTER_SPEC);
    void Promise.all(
      dims.map(async (dim) => {
        try {
          const res = await fetch(
            `${API_URL}/api/q/${registry}/options?dim=${encodeURIComponent(dim)}&f=${encodeURIComponent(fParam)}`,
            withRoleAuth(role)
          );
          const data = await res.json().catch(() => ({}));
          return [dim, Array.isArray(data.options) ? (data.options as DimOption[]) : []] as const;
        } catch {
          return [dim, [] as DimOption[]] as const;
        }
      })
    ).then((entries) => {
      if (active) setDimOptions(Object.fromEntries(entries));
    });
    return () => {
      active = false;
    };
  }, [mode, registry, options?.can_group, options?.role, role]);

  // Live group preview whenever group filters change
  const runPreview = useCallback(async () => {
    if (mode !== "group" || !options?.can_group) return;
    setPreviewing(true);
    setError("");
    try {
      const res = await fetch(
        `${API_URL}/api/messages/group/preview`,
        withRoleAuth(role, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            registry,
            spec,
            teamId: selectedTeamId,
            blockId: selectedBlockId,
            excludeIds,
          }),
        })
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || "Could not preview recipients.");
      setPreview(data as GroupPreviewResponse);
      setConfirmCount("");
    } catch (err) {
      setError(errorText(err, "Could not preview recipients."));
      setPreview(null);
    } finally {
      setPreviewing(false);
    }
  }, [mode, options?.can_group, role, registry, spec, selectedTeamId, selectedBlockId, excludeIds]);

  useEffect(() => {
    void Promise.resolve().then(runPreview);
  }, [runPreview]);

  const setDimValue = (dim: string, value: string) => {
    setExcludeIds([]);
    setSpec((current) => {
      const rest = current.all.filter((c) => c.dim !== dim);
      if (!value) return { ...current, all: rest };
      return { ...current, all: [...rest, { dim, op: "in", values: [value] }] };
    });
  };

  const getDimValue = (dim: string): string => {
    const clause = spec.all.find((c) => c.dim === dim);
    return clause && clause.values?.[0] != null ? String(clause.values[0]) : "";
  };

  const applyPreset = (preset: PresetOption) => {
    setRegistry(preset.registry);
    setSpec(preset.spec);
    setSelectedTeamId(null);
    setSelectedBlockId(null);
    setExcludeIds([]);
  };

  const clearGroupFilters = () => {
    setSpec(EMPTY_FILTER_SPEC);
    setSelectedTeamId(null);
    setSelectedBlockId(null);
    setExcludeIds([]);
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (subject.trim().length < 2) {
      setError("Enter a subject (at least 2 characters).");
      return;
    }
    if (body.trim().length < 2) {
      setError("Write your message.");
      return;
    }

    setSending(true);
    try {
      if (mode === "individual") {
        if (!selectedContact) {
          setError("Choose someone to message.");
          setSending(false);
          return;
        }
        const res = await fetch(
          `${API_URL}/api/messages`,
          withRoleAuth(role, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              to_role: selectedContact.role,
              to_id: selectedContact.id,
              subject: subject.trim(),
              body: body.trim(),
            }),
          })
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.message || "Could not send message.");
        toast.success(data.message || `Message sent to ${selectedContact.name}.`);
      } else {
        if (!preview || preview.total === 0) {
          setError("No recipients match this group filter.");
          setSending(false);
          return;
        }
        if (preview.requiresConfirmCount && Number(confirmCount) !== preview.total) {
          setError(`Type ${preview.total} to confirm sending to this large group.`);
          setSending(false);
          return;
        }
        const res = await fetch(
          `${API_URL}/api/messages/group/send`,
          withRoleAuth(role, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              previewToken: preview.previewToken,
              confirmCount: preview.requiresConfirmCount ? Number(confirmCount) : undefined,
              subject: subject.trim(),
              body: body.trim(),
            }),
          })
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.message || "Could not send group message.");
        toast.success(data.message || `Sent to ${data.delivered_count} recipients.`);
      }
      window.dispatchEvent(new Event("internet-messages-changed"));
      onClose();
    } catch (err) {
      setError(errorText(err, "Could not send message."));
    } finally {
      setSending(false);
    }
  };

  const badges = Array.from(new Set((options?.quick_contacts ?? []).map((c) => c.badge)));
  const visibleContacts = (options?.quick_contacts ?? []).filter(
    (c) => roleFilter === "all" || c.badge === roleFilter
  );

  const dimLabelMap: Record<string, string> = {
    campus_id: "Campus",
    college_id: "College",
    program_id: "Program",
    block_id: "Section / Block",
    company_id: "Company / Agency",
    deployment_status: "Status",
    hours_band: "Progress",
    verification_status: "Verification",
  };

  return createPortal(
    <div
      className="modal-backdrop fixed inset-0 z-(--z-modal) flex animate-fade-in items-end justify-center sm:items-center sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl animate-sheet-in sm:max-w-2xl sm:rounded-2xl sm:animate-dialog-in"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-(--role-hairline) px-4 py-3.5 sm:px-5">
          <div className="flex items-center gap-2.5">
            <span className="grid h-9 w-9 place-items-center rounded-xl bg-psu-50 text-psu-700">
              <Icon name={mode === "group" ? "users" : "chat"} size={18} />
            </span>
            <div>
              <h2 id={titleId} className="text-[16px] font-extrabold text-slate-900">
                {mode === "group" ? "Message a group" : "New message"}
              </h2>
              <p className="text-[12.5px] text-slate-500">
                {mode === "group"
                  ? "Filter recipients by role rules. Each person receives a private thread."
                  : "Choose who you want to write to."}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="grid h-10 w-10 place-items-center rounded-xl text-slate-500 hover:bg-slate-100 hover:text-slate-900"
          >
            <Icon name="close" size={18} />
          </button>
        </div>

        {/* Mode toggle for roles that support group messaging */}
        {options?.can_group && (
          <div className="flex gap-1.5 border-b border-(--role-hairline) bg-slate-50/70 px-4 py-2 sm:px-5">
            <button
              type="button"
              onClick={() => setMode("individual")}
              className={`inline-flex min-h-9 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-bold transition-colors ${
                mode === "individual"
                  ? "bg-psu-700 text-white"
                  : "bg-white text-slate-700 ring-1 ring-inset ring-slate-200 hover:bg-slate-100"
              }`}
            >
              <Icon name="user" size={14} />
              Individual
            </button>
            <button
              type="button"
              onClick={() => setMode("group")}
              className={`inline-flex min-h-9 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-bold transition-colors ${
                mode === "group"
                  ? "bg-psu-700 text-white"
                  : "bg-white text-slate-700 ring-1 ring-inset ring-slate-200 hover:bg-slate-100"
              }`}
            >
              <Icon name="users" size={14} />
              Filtered group
            </button>
          </div>
        )}

        {/* Scrollable body */}
        <form onSubmit={handleSend} className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-4 sm:px-5" noValidate>
          {mode === "individual" ? (
            <div className="space-y-3">
              {selectedContact ? (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-psu-200 bg-psu-50/70 px-3 py-2.5">
                  <div className="min-w-0">
                    <p className="text-xs font-bold uppercase tracking-wide text-psu-700">To · {selectedContact.badge}</p>
                    <p className="truncate text-[14.5px] font-bold text-slate-900">{selectedContact.name}</p>
                    {selectedContact.subtitle && (
                      <p className="truncate text-[12.5px] text-slate-600">{selectedContact.subtitle}</p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedContact(null)}
                    className="shrink-0 rounded-lg px-2.5 py-1 text-xs font-bold text-psu-700 hover:bg-psu-100"
                  >
                    Change
                  </button>
                </div>
              ) : (
                <>
                  <div className="relative">
                    <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">
                      <Icon name="search" size={16} />
                    </span>
                    <input
                      type="search"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder="Search by name, program, or company..."
                      className="field pl-9"
                    />
                  </div>
                  {badges.length > 1 && (
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => setRoleFilter("all")}
                        className={`rounded-full px-3 py-1 text-xs font-bold ${
                          roleFilter === "all" ? "bg-psu-700 text-white" : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                        }`}
                      >
                        All
                      </button>
                      {badges.map((b) => (
                        <button
                          key={b}
                          type="button"
                          onClick={() => setRoleFilter(b)}
                          className={`rounded-full px-3 py-1 text-xs font-bold ${
                            roleFilter === b ? "bg-psu-700 text-white" : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                          }`}
                        >
                          {b}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="max-h-52 divide-y divide-(--role-hairline) overflow-y-auto rounded-xl border border-(--role-hairline)">
                    {loadingOptions ? (
                      <p className="p-4 text-center text-sm text-slate-500">Loading contacts…</p>
                    ) : visibleContacts.length === 0 ? (
                      <p className="p-4 text-center text-sm text-slate-500">No matching contacts found.</p>
                    ) : (
                      visibleContacts.map((c) => (
                        <button
                          key={`${c.role}:${c.id}`}
                          type="button"
                          onClick={() => setSelectedContact(c)}
                          className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left hover:bg-psu-50/60"
                        >
                          <div className="min-w-0">
                            <p className="truncate text-[14px] font-bold text-slate-900">{c.name}</p>
                            <p className="truncate text-[12.5px] text-slate-500">{c.subtitle}</p>
                          </div>
                          <span className="shrink-0 rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-bold text-slate-700">
                            {c.badge}
                          </span>
                        </button>
                      ))
                    )}
                  </div>
                </>
              )}
            </div>
          ) : (
            <div className="space-y-3.5">
              {/* Target registry selector (when role has multiple) */}
              {options && options.registries.length > 1 && (
                <div className="flex flex-wrap gap-1.5">
                  {options.registries.map((reg) => (
                    <button
                      key={reg}
                      type="button"
                      onClick={() => {
                        setRegistry(reg);
                        clearGroupFilters();
                      }}
                      className={`rounded-full px-3 py-1.5 text-xs font-bold ${
                        registry === reg
                          ? "bg-psu-700 text-white"
                          : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                      }`}
                    >
                      {REGISTRY_LABELS[reg]}
                    </button>
                  ))}
                </div>
              )}

              {/* Supervisor Teams */}
              {options?.role === "supervisor" && options.teams.length > 0 && (
                <div>
                  <p className="mb-1.5 text-xs font-bold uppercase tracking-wide text-slate-500">Your teams</p>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedTeamId(null);
                        setExcludeIds([]);
                      }}
                      className={`rounded-full px-3 py-1 text-xs font-bold ${
                        selectedTeamId === null ? "bg-psu-700 text-white" : "bg-slate-100 text-slate-700"
                      }`}
                    >
                      All my interns
                    </button>
                    {options.teams.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => {
                          setSelectedTeamId(t.id);
                          setExcludeIds([]);
                        }}
                        className={`rounded-full px-3 py-1 text-xs font-bold ${
                          selectedTeamId === t.id ? "bg-psu-700 text-white" : "bg-slate-100 text-slate-700"
                        }`}
                      >
                        {t.name} ({t.member_count})
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Instructor Sections */}
              {options?.role === "instructor" && options.sections.length > 0 && (
                <div>
                  <p className="mb-1.5 text-xs font-bold uppercase tracking-wide text-slate-500">Your sections</p>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedBlockId(null);
                        setExcludeIds([]);
                      }}
                      className={`rounded-full px-3 py-1 text-xs font-bold ${
                        selectedBlockId === null ? "bg-psu-700 text-white" : "bg-slate-100 text-slate-700"
                      }`}
                    >
                      All my sections
                    </button>
                    {options.sections.map((sec) => (
                      <button
                        key={sec.block_id}
                        type="button"
                        onClick={() => {
                          setSelectedBlockId(sec.block_id);
                          setExcludeIds([]);
                        }}
                        className={`rounded-full px-3 py-1 text-xs font-bold ${
                          selectedBlockId === sec.block_id ? "bg-psu-700 text-white" : "bg-slate-100 text-slate-700"
                        }`}
                      >
                        {sec.label} ({sec.student_count})
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Quick Presets */}
              {options && options.presets.filter((p) => p.registry === registry).length > 0 && (
                <div>
                  <p className="mb-1.5 text-xs font-bold uppercase tracking-wide text-slate-500">Quick filters</p>
                  <div className="flex flex-wrap gap-1.5">
                    {options.presets
                      .filter((p) => p.registry === registry)
                      .map((preset) => (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => applyPreset(preset)}
                          className="rounded-full border border-psu-200 bg-psu-50/70 px-3 py-1 text-xs font-semibold text-psu-800 hover:bg-psu-100"
                        >
                          {preset.label}
                        </button>
                      ))}
                  </div>
                </div>
              )}

              {/* Saved Filter Views (Segments) */}
              {options && options.saved_views.filter((v) => v.registry === registry).length > 0 && (
                <div>
                  <p className="mb-1.5 text-xs font-bold uppercase tracking-wide text-slate-500">Saved segments</p>
                  <div className="flex flex-wrap gap-1.5">
                    {options.saved_views
                      .filter((v) => v.registry === registry)
                      .map((v) => (
                        <button
                          key={v.id}
                          type="button"
                          onClick={() => {
                            setSpec(v.spec);
                            setExcludeIds([]);
                          }}
                          className="rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                        >
                          {v.name}
                        </button>
                      ))}
                  </div>
                </div>
              )}

              {/* Adopted Filter Dimensions */}
              {registry !== "coordinators" && Object.keys(dimOptions).length > 0 && (
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {Object.entries(dimOptions).map(([dim, opts]) =>
                    opts.length === 0 ? null : (
                      <label key={dim} className="block">
                        <span className="mb-1 block text-xs font-bold text-slate-600">{dimLabelMap[dim] ?? dim}</span>
                        <select
                          value={getDimValue(dim)}
                          onChange={(e) => setDimValue(dim, e.target.value)}
                          className="field py-2 text-[13px]"
                        >
                          <option value="">Any {dimLabelMap[dim]?.toLowerCase() ?? dim}</option>
                          {opts.map((o) => (
                            <option key={o.id} value={o.id}>
                              {o.label} ({o.count})
                            </option>
                          ))}
                        </select>
                      </label>
                    )
                  )}
                </div>
              )}

              {/* Live Audience Preview Box */}
              <div className="rounded-xl border border-(--role-hairline) bg-slate-50 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="inline-flex h-7 min-w-7 items-center justify-center rounded-full bg-psu-700 px-2 text-xs font-extrabold text-white">
                      {previewing ? "…" : (preview?.total ?? 0)}
                    </span>
                    <div className="min-w-0">
                      <p className="text-[13px] font-bold text-slate-900">
                        {previewing
                          ? "Counting matching recipients…"
                          : preview
                            ? `${preview.total} ${preview.total === 1 ? "recipient" : "recipients"} matched`
                            : "Select filters above"}
                      </p>
                      {preview?.description && (
                        <p className="truncate text-[12px] text-slate-600">{preview.description}</p>
                      )}
                    </div>
                  </div>
                  {(spec.all.length > 0 || selectedTeamId !== null || selectedBlockId !== null || excludeIds.length > 0) && (
                    <button
                      type="button"
                      onClick={clearGroupFilters}
                      className="text-xs font-bold text-psu-700 hover:underline"
                    >
                      Reset filters
                    </button>
                  )}
                </div>

                {/* Small group (1-15): interactive removable recipient chips */}
                {preview && preview.tier === "small" && preview.sample.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {preview.sample.map((r) => (
                      <span
                        key={`${r.role}:${r.id}`}
                        className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-1 text-xs font-semibold text-slate-800 ring-1 ring-inset ring-slate-200"
                      >
                        {r.name}
                        <button
                          type="button"
                          onClick={() => setExcludeIds((cur) => [...cur, r.id])}
                          aria-label={`Remove ${r.name}`}
                          className="ml-0.5 text-slate-400 hover:text-red-600"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                {/* Medium / Large group: expandable sample list */}
                {preview && preview.tier !== "small" && preview.sample.length > 0 && (
                  <div className="mt-2">
                    <button
                      type="button"
                      onClick={() => setShowSample((s) => !s)}
                      className="text-xs font-bold text-psu-700 hover:underline"
                    >
                      {showSample ? "Hide recipient sample" : `Preview first ${preview.sample.length} recipients`}
                    </button>
                    {showSample && (
                      <ul className="mt-2 max-h-32 divide-y divide-slate-200/70 overflow-y-auto rounded-lg bg-white px-2.5 py-1 text-xs">
                        {preview.sample.map((r) => (
                          <li key={`${r.role}:${r.id}`} className="flex justify-between gap-2 py-1">
                            <span className="font-semibold text-slate-800">{r.name}</span>
                            <span className="truncate text-slate-500">{r.subtitle}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {/* Large group (>50) confirmation safeguard */}
                {preview?.requiresConfirmCount && (
                  <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-950">
                    <p className="font-bold">Large group safeguard ({preview.total} people)</p>
                    <label className="mt-1.5 block">
                      <span>Type <b>{preview.total}</b> to confirm sending:</span>
                      <input
                        type="number"
                        inputMode="numeric"
                        value={confirmCount}
                        onChange={(e) => setConfirmCount(e.target.value)}
                        placeholder={String(preview.total)}
                        className="field mt-1 max-w-36 bg-white py-1.5"
                      />
                    </label>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Subject + Message Body */}
          <div className="mt-4 space-y-3 border-t border-(--role-hairline) pt-4">
            <label className="block">
              <span className="mb-1 block text-xs font-bold text-slate-700">Subject</span>
              <input
                type="text"
                maxLength={150}
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                placeholder="What is this message about?"
                className="field"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-bold text-slate-700">Message</span>
              <textarea
                rows={4}
                maxLength={4000}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder="Write your message here..."
                className="field resize-y"
              />
            </label>
            <FormError message={error} />
          </div>

          {/* Footer actions */}
          <div className="mt-4 flex items-center justify-end gap-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
            <Button type="button" variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              busy={sending}
              disabled={
                sending ||
                (mode === "individual" && !selectedContact) ||
                (mode === "group" && (!preview || preview.total === 0 || (preview.requiresConfirmCount && Number(confirmCount) !== preview.total)))
              }
            >
              {sending
                ? "Sending…"
                : mode === "group" && preview
                  ? `Send to ${preview.total}`
                  : "Send message"}
            </Button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}
