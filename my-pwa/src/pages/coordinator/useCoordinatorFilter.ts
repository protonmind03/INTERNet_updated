import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { encodeSpec, isEmptySpec, useQueryFilter, type Clause, type FilterSpec } from "../../lib/useQueryFilter";
import { sameId } from "../../lib/ids";
import { loadFilterOptions, narrowed, NO_OPTIONS, settle, type FilterOptions } from "./coordinatorFilterOptions";

/*
|--------------------------------------------------------------------------
| WHICH STUDENTS: THE COORDINATOR'S FILTERS (G-1)
|--------------------------------------------------------------------------
|
| The coordinator's pages can be narrowed to some of the students: by term,
| college, program, block, company and supervisor. The choice is held by
| the shared filter engine (lib/useQueryFilter, registry "trainees"): it
| lives in the address as ?f=, and FilterPanel draws it.
|
| Everything stays live: the choices offered are the coordinator's own
| lists (coordinatorFilterOptions.ts), and `query` turns the choice into the
| six parameters every coordinator route takes
| (backend/src/services/studentScope.ts), "term=3&program=7".
|
| The choice carries from page to page for the session, as before, and an
| older address ("?program=7") still opens with that choice made.
|
*/

export const FILTER_KEYS = ["term", "college", "program", "block", "company", "supervisor"] as const;
export type FilterKey = (typeof FILTER_KEYS)[number];
export type StudentFilters = Record<FilterKey, string>;

/** The engine's dimension for each of the six choices. */
export const FILTER_DIMS: Record<FilterKey, string> = {
  term: "term_id",
  college: "college_id",
  program: "program_id",
  block: "block_id",
  company: "company_id",
  supervisor: "supervisor_id",
};

const EMPTY: StudentFilters = { term: "", college: "", program: "", block: "", company: "", supervisor: "" };
/** The choices that have a "none" ("students with no block"). */
const HAS_NONE: ReadonlySet<FilterKey> = new Set(["term", "block", "supervisor"]);

const STORE = "inb_coordinator_filters";

function remembered(): StudentFilters {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORE) || "null") as Partial<StudentFilters> | null;
    const filters = { ...EMPTY };
    if (saved && typeof saved === "object") {
      for (const key of FILTER_KEYS) if (typeof saved[key] === "string") filters[key] = saved[key] as string;
    }
    return filters;
  } catch {
    return { ...EMPTY };
  }
}

function remember(filters: StudentFilters): void {
  try {
    sessionStorage.setItem(STORE, JSON.stringify(filters));
  } catch {
    /* private mode: the choice lasts for this page only */
  }
}

/** The six choices as an engine filter. */
export function specOf(filters: Partial<StudentFilters>): FilterSpec {
  const all: Clause[] = [];
  for (const key of FILTER_KEYS) {
    const value = (filters[key] || "").trim();
    if (!value) continue;
    if (value === "none" && HAS_NONE.has(key)) all.push({ dim: FILTER_DIMS[key], op: "isEmpty" });
    else all.push({ dim: FILTER_DIMS[key], op: "in", values: [value] });
  }
  return { all, any: [], not: [] };
}

/** The engine filter as the six choices; clauses on other dimensions are not the coordinator pages'. */
export function filtersOf(spec: FilterSpec): StudentFilters {
  const filters = { ...EMPTY };
  for (const key of FILTER_KEYS) {
    const clause = spec.all.find((c) => c.dim === FILTER_DIMS[key]);
    if (!clause) continue;
    if (clause.op === "isEmpty" && HAS_NONE.has(key)) filters[key] = "none";
    else if (clause.op === "in" && clause.values?.[0] !== undefined) filters[key] = String(clause.values[0]);
  }
  return filters;
}

/** "term=3&program=7", or "" when nothing is chosen. */
export function queryOf(filters: StudentFilters): string {
  const sent = new URLSearchParams();
  for (const key of FILTER_KEYS) if (filters[key]) sent.set(key, filters[key]);
  return sent.toString();
}

const NONE_WORDS: Record<string, string> = {
  term: "students with no term",
  block: "students with no block",
  supervisor: "students with no supervisor",
};
const KEY_WORDS: Record<FilterKey, string> = {
  term: "Term",
  college: "College",
  program: "Program",
  block: "Block",
  company: "Company",
  supervisor: "Supervisor",
};

/**
 * `remember: false` is for a page where a filter left over from another
 * page would mislead (the audit log): it then uses its address only.
 */
export function useCoordinatorFilter({ remember: remembers = true }: { remember?: boolean } = {}) {
  const filter = useQueryFilter("trainees", { role: "coordinator", enabled: false, remember: false });
  const { spec, setSpec } = filter;
  const [options, setOptions] = useState<FilterOptions>(NO_OPTIONS);
  // Whether the lists have come: until then the panel's choices are empty.
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let current = true;
    void loadFilterOptions()
      .then((loaded) => {
        if (current) setOptions(loaded);
      })
      .finally(() => {
        if (current) setReady(true);
      });
    return () => {
      current = false;
    };
  }, []);
  const [params, setParams] = useSearchParams();

  // Once, on opening: an older address's six parameters, or the session's choice.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const fromAddress = { ...EMPTY };
    let inAddress = false;
    for (const key of FILTER_KEYS) {
      const value = params.get(key);
      if (value) {
        fromAddress[key] = value;
        inAddress = true;
      }
    }
    if (inAddress) {
      // One write: the old keys go and the same choice is put as ?f=.
      setParams(
        (current) => {
          const updated = new URLSearchParams(current);
          for (const key of FILTER_KEYS) updated.delete(key);
          const encoded = encodeSpec(specOf(fromAddress));
          if (encoded) updated.set("f", encoded);
          return updated;
        },
        { replace: true }
      );
      return;
    }
    if (remembers && isEmptySpec(spec)) {
      const saved = remembered();
      if (FILTER_KEYS.some((key) => saved[key])) setSpec(specOf(saved));
    }
  }, [params, remembers, setParams, setSpec, spec]);

  const filters = useMemo(() => filtersOf(spec), [spec]);
  const query = useMemo(() => queryOf(filters), [filters]);

  useEffect(() => {
    if (remembers && started.current) remember(filters);
  }, [remembers, filters]);

  // A choice below another that no longer fits it is cleared (a program
  // outside the chosen college); so is one that no longer exists.
  useEffect(() => {
    if (options === NO_OPTIONS) return;
    const known: Record<FilterKey, (value: string) => boolean> = {
      term: (value) => value === "none" || options.terms.length === 0 || options.terms.some((item) => sameId(item.id, value)),
      college: (value) => options.colleges.length === 0 || options.colleges.some((item) => sameId(item.id, value)),
      program: (value) => options.programs.length === 0 || options.programs.some((item) => sameId(item.id, value)),
      block: (value) => value === "none" || options.blocks.length === 0 || options.blocks.some((item) => sameId(item.id, value)),
      company: (value) => options.companies.length === 0 || options.companies.some((item) => sameId(item.id, value)),
      supervisor: (value) =>
        value === "none" || options.supervisors.length === 0 || options.supervisors.some((item) => sameId(item.supervisor_id, value)),
    };
    const cleaned = settle(filters, options);
    for (const key of FILTER_KEYS) if (cleaned[key] && !known[key](cleaned[key])) cleaned[key] = "";
    if (FILTER_KEYS.some((key) => cleaned[key] !== filters[key])) setSpec(specOf(cleaned));
  }, [options, filters, setSpec]);

  const choices = useMemo(() => narrowed(options, filters), [options, filters]);

  const labelOf = useCallback(
    (key: FilterKey): string => {
      const value = filters[key];
      if (!value) return "";
      if (value === "none") return NONE_WORDS[key] || "none";
      switch (key) {
        case "term":
          return options.terms.find((item) => sameId(item.id, value))?.name || value;
        case "college":
          return options.colleges.find((item) => sameId(item.id, value))?.name || value;
        case "program":
          return options.programs.find((item) => sameId(item.id, value))?.short_code || value;
        case "block":
          return options.blocks.find((item) => sameId(item.id, value))?.name || value;
        case "company":
          return options.companies.find((item) => sameId(item.id, value))?.name || value;
        case "supervisor":
          return options.supervisors.find((item) => sameId(item.supervisor_id, value))?.name || value;
      }
    },
    [filters, options]
  );

  /** Puts a whole set of choices in place at once (a saved view). Keys not given are cleared. */
  const apply = useCallback((next: Partial<StudentFilters>) => setSpec(specOf({ ...EMPTY, ...next })), [setSpec]);
  const clear = useCallback(() => setSpec({ all: [], any: [], not: [] }), [setSpec]);

  /** Which students a page or an export covers, in words: "Program: BSIT: …; Block: BSIT 4A". */
  const describe = useCallback((): string => {
    const named = FILTER_KEYS.filter((key) => filters[key]).map((key) => `${KEY_WORDS[key]}: ${labelOf(key)}`);
    return named.length > 0 ? named.join("; ") : "All students";
  }, [filters, labelOf]);

  return {
    filter,
    filters,
    query,
    active: query !== "",
    apply,
    clear,
    labelOf,
    describe,
    options,
    choices,
    ready,
  };
}

export type CoordinatorFilterState = ReturnType<typeof useCoordinatorFilter>;
