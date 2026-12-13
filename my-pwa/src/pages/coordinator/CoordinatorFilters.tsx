import FilterPanel, { type FilterDimensionConfig } from "../../components/filters/FilterPanel";
import SavedViews from "./SavedViews";
import { FILTER_DIMS, type CoordinatorFilterState, type FilterKey } from "./useCoordinatorFilter";

/*
|--------------------------------------------------------------------------
| WHICH STUDENTS (G-1)
|--------------------------------------------------------------------------
|
| The same six choices on every coordinator page that lists or counts
| students, drawn by the shared FilterPanel (on a phone, one Filters button
| and a sheet). The state is held by useCoordinatorFilter; the lists are
| the coordinator's own, live, each narrowed by the levels above it. A
| level with nothing to choose from is left out (no blocks made yet, say),
| unless it is chosen. The coordinator's saved views sit beside it.
|
*/

export default function CoordinatorFilters({
  state,
  /** Says what the choices narrow on this page, when it is not plainly "the students". */
  note,
}: {
  state: CoordinatorFilterState;
  note?: string;
}) {
  const { filters, options, choices } = state;
  // A block's term is said when it is not the term already chosen.
  const blockLabel = (name: string, termName: string | null) => (!filters.term && termName ? `${name} (${termName})` : name);

  const all: Array<{ key: FilterKey; has: boolean; config: Omit<FilterDimensionConfig, "dim"> }> = [
    {
      key: "term",
      has: options.terms.length > 0,
      config: {
        label: "Term",
        allLabel: "All terms",
        noneLabel: "No term",
        staticOptions: choices.terms.map((item) => ({ id: String(item.id), label: `${item.name}${item.is_closed ? " (closed)" : ""}` })),
      },
    },
    {
      key: "college",
      has: options.colleges.length > 0,
      config: {
        label: "College",
        allLabel: "All colleges",
        staticOptions: choices.colleges.map((item) => ({
          id: String(item.id),
          label: item.short_name ? `${item.short_name}: ${item.name}` : item.name,
        })),
      },
    },
    {
      key: "program",
      has: options.programs.length > 0,
      config: {
        label: "Program",
        allLabel: "All programs",
        staticOptions: choices.programs.map((item) => ({ id: String(item.id), label: `${item.short_code}: ${item.name}` })),
      },
    },
    {
      key: "block",
      has: options.blocks.length > 0,
      config: {
        label: "Block",
        allLabel: "All blocks",
        noneLabel: "No block",
        staticOptions: choices.blocks.map((item) => ({ id: String(item.id), label: blockLabel(item.name, item.term_name) })),
      },
    },
    {
      key: "company",
      has: options.companies.length > 0,
      config: {
        label: "Company",
        allLabel: "All companies",
        staticOptions: choices.companies.map((item) => ({ id: String(item.id), label: item.name })),
      },
    },
    {
      key: "supervisor",
      has: options.supervisors.length > 0,
      config: {
        label: "Supervisor",
        allLabel: "All supervisors",
        noneLabel: "No supervisor",
        staticOptions: choices.supervisors.map((item) => ({ id: item.supervisor_id, label: item.name })),
      },
    },
  ];
  const dimensions: FilterDimensionConfig[] = all
    .filter((d) => d.has || Boolean(filters[d.key]))
    .map((d) => ({ dim: FILTER_DIMS[d.key], ...d.config }));

  return (
    <div className="print:hidden">
      <FilterPanel
        filter={state.filter}
        label="Which students"
        dimensions={dimensions}
        showSearch={false}
        showCount={false}
        note={note ?? (state.active ? "Showing only the students these choices leave." : undefined)}
        actions={<SavedViews state={state} />}
      />
    </div>
  );
}
