import { useId, useMemo, useState, type ReactNode } from "react";
import Icon from "../Icon";
import FilterChipsRow from "./FilterChipsRow";
import FilterSheet from "./FilterSheet";
import { useMediaQuery } from "../../lib/useMediaQuery";
import {
  specsEqual,
  type Clause,
  type OptionValue,
  type QueryFilterHandle,
} from "../../lib/useQueryFilter";

/*
|--------------------------------------------------------------------------
| UNIFIED FILTER PANEL (Plan C Task 6)
|--------------------------------------------------------------------------
|
| Desktop: search input + scoped dimension selects + sort + preset chips
|          + removable active chips + optional CSV/XLSX export buttons.
| Phone (< 768px): search + preset chips + single "Filters" button opening
|          an accessible bottom sheet (FilterSheet) with >= 44px controls.
| Offline: shows "Showing saved results from <time>" banner and disables
|          export / write actions while fromCache is true.
|
*/

export type FilterDimensionConfig = {
  dim: string;
  label: string;
  kind?: "select" | "boolean" | "dateRange";
  allLabel?: string;
  /** Optional static options (used when the dimension is an enum like hours_band). */
  staticOptions?: Array<{ id: string; label: string }>;
  /** G-1: adds a last choice for records with no value ("No block"), sent as isEmpty. */
  noneLabel?: string;
};

/** The select value that stands for a dimension's "none" choice. */
const NONE = "__none__";

export type SortOption = {
  value: string;
  label: string;
};

function formatSavedTime(iso: string | null): string {
  if (!iso) return "earlier";
  try {
    return new Date(iso).toLocaleString("en-PH", {
      timeZone: "Asia/Manila",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

function DimensionControl({
  config,
  clause,
  options,
  onLoadOptions,
  onChange,
  onClear,
}: {
  config: FilterDimensionConfig;
  clause?: Clause;
  options: OptionValue[];
  onLoadOptions: () => void;
  onChange: (clause: Clause) => void;
  onClear: () => void;
}) {
  const id = useId();
  const kind = config.kind ?? "select";

  if (kind === "boolean") {
    const val = clause?.values?.[0] === true ? "true" : clause?.values?.[0] === false ? "false" : "";
    return (
      <div className="min-w-0">
        <label htmlFor={id} className="mb-1 block text-xs font-medium text-slate-600">
          {config.label}
        </label>
        <select
          id={id}
          value={val}
          onChange={(e) => {
            if (!e.target.value) onClear();
            else onChange({ dim: config.dim, op: "eq", values: [e.target.value === "true"] });
          }}
          className={`min-h-11 w-full rounded-xl border bg-white px-3 text-sm text-slate-800 focus:border-psu-600 focus:outline-none focus:ring-2 focus:ring-psu-600/20 ${
            val ? "border-psu-600 font-medium" : "border-slate-300"
          }`}
        >
          <option value="">{config.allLabel || `All ${config.label.toLowerCase()}`}</option>
          <option value="true">Yes</option>
          <option value="false">No</option>
        </select>
      </div>
    );
  }

  if (kind === "dateRange") {
    const fromVal = typeof clause?.from === "string" ? clause.from : "";
    const toVal = typeof clause?.to === "string" ? clause.to : "";
    return (
      <div className="min-w-0">
        <span className="mb-1 block text-xs font-medium text-slate-600">{config.label}</span>
        <div className="grid grid-cols-2 gap-1.5">
          <input
            type="date"
            aria-label={`${config.label} from`}
            value={fromVal}
            onChange={(e) => {
              const nextFrom = e.target.value;
              if (!nextFrom && !toVal) onClear();
              else onChange({ dim: config.dim, op: "between", from: nextFrom || undefined, to: toVal || undefined });
            }}
            className="min-h-11 w-full rounded-xl border border-slate-300 bg-white px-2 text-xs text-slate-800 focus:border-psu-600 focus:outline-none"
          />
          <input
            type="date"
            aria-label={`${config.label} to`}
            value={toVal}
            onChange={(e) => {
              const nextTo = e.target.value;
              if (!fromVal && !nextTo) onClear();
              else onChange({ dim: config.dim, op: "between", from: fromVal || undefined, to: nextTo || undefined });
            }}
            className="min-h-11 w-full rounded-xl border border-slate-300 bg-white px-2 text-xs text-slate-800 focus:border-psu-600 focus:outline-none"
          />
        </div>
      </div>
    );
  }

  const currentVal =
    clause?.op === "isEmpty" ? NONE : clause?.values?.[0] !== undefined ? String(clause.values[0]) : "";
  const list = config.staticOptions
    ? config.staticOptions.map((o) => ({ id: o.id, label: o.label, count: -1 }))
    : options;

  return (
    <div className="min-w-0">
      <label htmlFor={id} className="mb-1 block text-xs font-medium text-slate-600">
        {config.label}
      </label>
      <select
        id={id}
        value={currentVal}
        onFocus={config.staticOptions ? undefined : onLoadOptions}
        onMouseDown={config.staticOptions ? undefined : onLoadOptions}
        onChange={(e) => {
          const v = e.target.value;
          if (!v) onClear();
          else if (v === NONE) onChange({ dim: config.dim, op: "isEmpty" });
          else onChange({ dim: config.dim, op: "in", values: [v] });
        }}
        className={`min-h-11 w-full rounded-xl border bg-white px-3 text-sm text-slate-800 focus:border-psu-600 focus:outline-none focus:ring-2 focus:ring-psu-600/20 ${
          currentVal ? "border-psu-600 font-medium" : "border-slate-300"
        }`}
      >
        <option value="">{config.allLabel || `All ${config.label.toLowerCase()}`}</option>
        {list.map((opt) => (
          <option key={opt.id} value={opt.id}>
            {opt.count >= 0 ? `${opt.label} (${opt.count})` : opt.label}
          </option>
        ))}
        {config.noneLabel && <option value={NONE}>{config.noneLabel}</option>}
      </select>
    </div>
  );
}

export default function FilterPanel<Row = Record<string, unknown>>({
  filter,
  dimensions = [],
  sorts = [],
  searchPlaceholder = "Search name, ID, or email…",
  showSearch = true,
  showExport = false,
  exportColumns,
  showAsOf = false,
  showCount = true,
  label = "Filters",
  note,
  actions,
}: {
  filter: QueryFilterHandle<Row>;
  dimensions?: FilterDimensionConfig[];
  sorts?: SortOption[];
  searchPlaceholder?: string;
  showSearch?: boolean;
  showExport?: boolean;
  exportColumns?: string[];
  /** Show plain "as of <time>" text (analytics only; never a blinking live indicator). */
  showAsOf?: boolean;
  /** G-1: off where the panel only narrows another list (no rows of its own to count). */
  showCount?: boolean;
  /** The panel's accessible name. */
  label?: string;
  /** G-1: one line saying what the choices narrow on this page. */
  note?: ReactNode;
  actions?: ReactNode;
}) {
  const wide = useMediaQuery("(min-width: 768px)");
  const [sheetOpen, setSheetOpen] = useState(false);
  const searchId = useId();
  const sortId = useId();

  const { spec, setClause, removeClause, clear, applyPreset, presets, query, options, sort, setSort, exportData, exporting, activeCount } = filter;

  const qClause = spec.all.find((c) => c.dim === "q");
  const searchValue = typeof qClause?.values?.[0] === "string" ? qClause.values[0] : "";

  const dimensionLabels = useMemo(() => {
    const map: Record<string, string> = { q: "Search" };
    for (const d of dimensions) map[d.dim] = d.label;
    return map;
  }, [dimensions]);

  const valueLabels = useMemo(() => {
    const map: Record<string, Record<string, string>> = {};
    for (const d of dimensions) {
      const entries: Record<string, string> = {};
      if (d.staticOptions) {
        for (const o of d.staticOptions) entries[o.id] = o.label;
      } else {
        for (const o of options(d.dim).values) entries[String(o.id)] = o.label;
      }
      if (d.noneLabel) entries[NONE] = d.noneLabel;
      map[d.dim] = entries;
    }
    return map;
  }, [dimensions, options]);

  const controls = dimensions.map((d) => {
    const opt = options(d.dim);
    return (
      <DimensionControl
        key={d.dim}
        config={d}
        clause={spec.all.find((c) => c.dim === d.dim)}
        options={opt.values}
        onLoadOptions={opt.load}
        onChange={(clause) => setClause(clause, "all")}
        onClear={() => removeClause(d.dim, "all")}
      />
    );
  });

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-sm sm:p-4" aria-label={label}>
      {/* Offline cached-results banner */}
      {query.fromCache && (
        <div
          role="status"
          className="mb-3 flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900"
        >
          <Icon name="alert" size={16} className="shrink-0 text-amber-700" />
          <span>Showing saved results from {formatSavedTime(query.savedAt)}. Exports and bulk actions are paused offline.</span>
        </div>
      )}

      {/* Preset quick chips */}
      {presets.length > 0 && (
        <div className="mb-3 flex items-center gap-2 overflow-x-auto pb-1" role="group" aria-label="Quick presets">
          {presets.map((preset) => {
            const active = specsEqual(spec, preset.spec);
            return (
              <button
                key={preset.id}
                type="button"
                aria-pressed={active}
                onClick={() => (active ? clear() : applyPreset(preset))}
                className={`min-h-11 shrink-0 rounded-full px-3.5 text-xs font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-psu-600 ${
                  active
                    ? "bg-psu-700 text-white shadow-sm"
                    : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                }`}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      )}

      {/* Top toolbar row: search + mobile filter trigger + sort + export */}
      <div className="flex flex-wrap items-end gap-2.5">
        {showSearch && (
          <div className="min-w-[180px] flex-1">
            <label htmlFor={searchId} className="sr-only">
              {searchPlaceholder}
            </label>
            <div className="relative">
              <Icon
                name="search"
                size={16}
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"
              />
              <input
                id={searchId}
                type="search"
                value={searchValue}
                placeholder={searchPlaceholder}
                onChange={(e) => {
                  const v = e.target.value;
                  if (!v.trim()) removeClause("q", "all");
                  else setClause({ dim: "q", op: "text", values: [v] }, "all");
                }}
                className="min-h-11 w-full rounded-xl border border-slate-300 bg-white pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-psu-600 focus:outline-none focus:ring-2 focus:ring-psu-600/20"
              />
            </div>
          </div>
        )}

        {!wide && dimensions.length > 0 && (
          <button
            type="button"
            onClick={() => {
              for (const d of dimensions) {
                if (!d.staticOptions) options(d.dim).load();
              }
              setSheetOpen(true);
            }}
            aria-expanded={sheetOpen}
            className={`inline-flex min-h-11 items-center gap-2 rounded-xl px-4 text-sm font-semibold ring-1 ring-inset focus:outline-none focus:ring-2 focus:ring-psu-600 ${
              activeCount > 0
                ? "bg-psu-50 text-psu-800 ring-psu-300"
                : "bg-white text-slate-700 ring-slate-300"
            }`}
          >
            <Icon name="filter" size={16} />
            <span>Filters</span>
            {activeCount > 0 && (
              <span className="rounded-full bg-psu-700 px-2 py-0.5 text-[11px] font-bold text-white">
                {activeCount}
              </span>
            )}
          </button>
        )}

        {sorts.length > 0 && (
          <div className="min-w-[150px]">
            <label htmlFor={sortId} className="sr-only">
              Sort by
            </label>
            <select
              id={sortId}
              value={sort}
              onChange={(e) => setSort(e.target.value)}
              className="min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm text-slate-800 focus:border-psu-600 focus:outline-none focus:ring-2 focus:ring-psu-600/20"
            >
              {sorts.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
          </div>
        )}

        {showExport && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={query.fromCache || exporting}
              onClick={() => void exportData("csv", exportColumns)}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45 focus:outline-none focus:ring-2 focus:ring-psu-600"
            >
              <Icon name="download" size={15} />
              CSV
            </button>
            <button
              type="button"
              disabled={query.fromCache || exporting}
              onClick={() => void exportData("xlsx", exportColumns)}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45 focus:outline-none focus:ring-2 focus:ring-psu-600"
            >
              <Icon name="download" size={15} />
              XLSX
            </button>
          </div>
        )}

        {actions}
      </div>

      {/* Desktop dimension grid */}
      {wide && dimensions.length > 0 && (
        <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">{controls}</div>
      )}

      {/* Active filter chips */}
      <FilterChipsRow
        spec={spec}
        dimensionLabels={dimensionLabels}
        valueLabels={valueLabels}
        onRemove={(dim, group) => removeClause(dim, group)}
        onClearAll={clear}
      />

      {/* Footer count + optional plain asOf */}
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
        {note && <p className="text-slate-600">{note}</p>}
        {showCount && (
          <span>
            {query.loading ? "Loading…" : `${query.total.toLocaleString()} matching`}
          </span>
        )}
        {showAsOf && query.asOf && (
          <span>as of {formatSavedTime(query.asOf)}</span>
        )}
      </div>

      {/* Mobile bottom sheet */}
      <FilterSheet
        open={!wide && sheetOpen}
        activeCount={activeCount}
        onClose={() => setSheetOpen(false)}
        onClearAll={() => {
          clear();
          setSheetOpen(false);
        }}
        onApply={() => setSheetOpen(false)}
      >
        {controls}
      </FilterSheet>
    </section>
  );
}
