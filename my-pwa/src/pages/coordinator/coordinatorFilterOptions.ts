import { coordinatorRequest } from "./request";
import { sameId } from "../../lib/ids";
import type { StudentFilters } from "./useCoordinatorFilter";

/*
| The lists the coordinator's filters choose from (G-1: moved here from
| useStudentFilters.ts unchanged). Read live from the coordinator's own
| routes, so a block made a minute ago is there to choose, and narrowed
| level by level: a college leaves only its programs, a program only its
| blocks, a term only its blocks, a company only its supervisors.
*/

export type TermOption = { id: number; name: string; is_closed: boolean };
type College = { id: number; name: string; short_name: string | null; is_active: boolean };
type Program = { id: number; college_id: number; name: string; short_code: string; is_active: boolean };
type Block = {
  id: number;
  program_id: number;
  term_id: number | null;
  name: string;
  term_name: string | null;
  is_active: boolean;
};
type Company = { id: number; name: string; is_active: boolean };
type Supervisor = { supervisor_id: string; name: string; company_id?: number | null; is_active?: boolean };

export type FilterOptions = {
  terms: TermOption[];
  colleges: College[];
  programs: Program[];
  blocks: Block[];
  companies: Company[];
  supervisors: Supervisor[];
};

export const NO_OPTIONS: FilterOptions = { terms: [], colleges: [], programs: [], blocks: [], companies: [], supervisors: [] };

// Asked for once per visit, however many pages are opened.
let cached: FilterOptions | null = null;
let loading: Promise<FilterOptions> | null = null;

/** Forgets the lists, after the Programs page changed them. */
export function refreshFilterOptions(): void {
  cached = null;
  loading = null;
}

export function loadFilterOptions(): Promise<FilterOptions> {
  if (cached) return Promise.resolve(cached);
  // Each list is asked for by itself: a page still filters by the others
  // if one of them cannot be loaded.
  const list = <T,>(path: string, pick: (data: Record<string, unknown>) => unknown): Promise<T[]> =>
    coordinatorRequest<Record<string, unknown>>(path)
      .then((data) => (Array.isArray(pick(data)) ? (pick(data) as T[]) : []))
      .catch(() => []);
  loading ??= Promise.all([
    list<TermOption>("/api/coordinator/terms", (data) => data.terms),
    coordinatorRequest<{ colleges: College[]; programs: Program[]; blocks: Block[] }>("/api/coordinator/academics").catch(
      () => ({ colleges: [], programs: [], blocks: [] })
    ),
    list<Company>("/api/coordinator/company-records", (data) => data.companies),
    list<Supervisor>("/api/coordinator/supervisors", (data) => data.supervisors),
  ]).then(([terms, academics, companies, supervisors]) => {
    cached = {
      terms,
      colleges: academics.colleges || [],
      programs: academics.programs || [],
      blocks: academics.blocks || [],
      companies,
      supervisors,
    };
    return cached;
  });
  return loading;
}

/**
 * What can be chosen at each level, given what is chosen above it. An
 * inactive row is offered only while it is the one chosen, so a filter on
 * a closed term's block can still be seen and cleared.
 */
export function narrowed(options: FilterOptions, filters: StudentFilters): FilterOptions {
  const collegePrograms = (collegeId: string) =>
    new Set(options.programs.filter((item) => sameId(item.college_id, collegeId)).map((item) => item.id));
  const programs = options.programs.filter(
    (item) =>
      (item.is_active || sameId(item.id, filters.program)) &&
      (!filters.college || sameId(item.college_id, filters.college))
  );
  const inCollege = filters.college ? collegePrograms(filters.college) : null;
  const blocks = options.blocks.filter(
    (item) =>
      (item.is_active || sameId(item.id, filters.block)) &&
      (!filters.program || sameId(item.program_id, filters.program)) &&
      (!inCollege || inCollege.has(item.program_id)) &&
      (!filters.term || filters.term === "none"
        ? filters.term !== "none" || item.term_id === null
        : sameId(item.term_id, filters.term))
  );
  return {
    terms: options.terms,
    colleges: options.colleges.filter((item) => item.is_active || sameId(item.id, filters.college)),
    programs,
    blocks,
    companies: options.companies.filter((item) => item.is_active !== false || sameId(item.id, filters.company)),
    supervisors: options.supervisors.filter(
      (item) =>
        (item.is_active !== false || sameId(item.supervisor_id, filters.supervisor)) &&
        (!filters.company || sameId(item.company_id, filters.company))
    ),
  };
}

/** Clears the choices below `changed` that no longer fit what is above them. */
export function settle(filters: StudentFilters, options: FilterOptions): StudentFilters {
  const next = { ...filters };
  const program = options.programs.find((item) => sameId(item.id, next.program));
  if (next.college && program && !sameId(program.college_id, next.college)) next.program = "";
  const block = options.blocks.find((item) => sameId(item.id, next.block));
  if (block) {
    const blockProgram = options.programs.find((item) => item.id === block.program_id);
    if (
      (next.program && !sameId(block.program_id, next.program)) ||
      (next.college && blockProgram && !sameId(blockProgram.college_id, next.college)) ||
      (next.term && next.term !== "none" && !sameId(block.term_id, next.term)) ||
      (next.term === "none" && block.term_id !== null)
    ) {
      next.block = "";
    }
  }
  const supervisor = options.supervisors.find((item) => sameId(item.supervisor_id, next.supervisor));
  if (next.company && supervisor && !sameId(supervisor.company_id, next.company)) next.supervisor = "";
  return next;
}

