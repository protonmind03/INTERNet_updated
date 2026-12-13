import Icon from "../Icon";
import type { Clause, FilterSpec } from "../../lib/useQueryFilter";

export type DimensionLabelMap = Record<string, string>;

function formatClauseValue(clause: Clause, valueLabels?: Record<string, string>): string {
  // A dimension may name its "none" choice (FilterPanel noneLabel), keyed "__none__".
  if (clause.op === "isEmpty") return valueLabels?.["__none__"] || "empty";
  if (clause.op === "notEmpty") return "has value";
  if (clause.op === "between") {
    const a = clause.from ?? "…";
    const b = clause.to ?? "…";
    return `${a} – ${b}`;
  }
  const vals = Array.isArray(clause.values) ? clause.values : [];
  if (vals.length === 0) return "";
  return vals
    .map((v) => {
      const s = String(v);
      return valueLabels?.[s] || s;
    })
    .join(", ");
}

export default function FilterChipsRow({
  spec,
  dimensionLabels = {},
  valueLabels = {},
  onRemove,
  onClearAll,
}: {
  spec: FilterSpec;
  dimensionLabels?: DimensionLabelMap;
  valueLabels?: Record<string, Record<string, string>>;
  onRemove: (dim: string, group: "all" | "not") => void;
  onClearAll: () => void;
}) {
  const chips: Array<{ key: string; dim: string; group: "all" | "not"; label: string; stale: boolean }> = [];

  for (const clause of spec.all) {
    const dimLabel = dimensionLabels[clause.dim] || clause.dim.replace(/_/g, " ");
    const val = formatClauseValue(clause, valueLabels[clause.dim]);
    chips.push({
      key: `all:${clause.dim}`,
      dim: clause.dim,
      group: "all",
      label: clause.stale ? `${dimLabel}: ${val || "saved value"} — no longer exists` : val ? `${dimLabel}: ${val}` : dimLabel,
      stale: Boolean(clause.stale),
    });
  }

  for (const clause of spec.not) {
    const dimLabel = dimensionLabels[clause.dim] || clause.dim.replace(/_/g, " ");
    const val = formatClauseValue(clause, valueLabels[clause.dim]);
    chips.push({
      key: `not:${clause.dim}`,
      dim: clause.dim,
      group: "not",
      label: clause.stale
        ? `Not ${dimLabel}: ${val || "saved value"} — no longer exists`
        : val
          ? `Not ${dimLabel}: ${val}`
          : `Not ${dimLabel}`,
      stale: Boolean(clause.stale),
    });
  }

  if (chips.length === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-2 pt-2" role="region" aria-label="Active filters">
      {chips.map((chip) => (
        <span
          key={chip.key}
          className={`inline-flex min-h-9 items-center gap-1.5 rounded-full px-3 text-xs font-medium ring-1 ring-inset ${
            chip.stale
              ? "bg-amber-50 text-amber-900 ring-amber-300"
              : chip.group === "not"
                ? "bg-rose-50 text-rose-800 ring-rose-200"
                : "bg-psu-50 text-psu-900 ring-psu-200"
          }`}
        >
          <span>{chip.label}</span>
          <button
            type="button"
            onClick={() => onRemove(chip.dim, chip.group)}
            aria-label={`Remove ${chip.label} filter`}
            className="inline-flex h-6 w-6 items-center justify-center rounded-full hover:bg-black/10 focus:outline-none focus:ring-2 focus:ring-psu-600"
          >
            <Icon name="close" size={14} />
          </button>
        </span>
      ))}
      <button
        type="button"
        onClick={onClearAll}
        className="min-h-9 rounded-lg px-2.5 text-xs font-semibold text-psu-700 hover:bg-psu-50 focus:outline-none focus:ring-2 focus:ring-psu-600"
      >
        Clear all
      </button>
    </div>
  );
}
