import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { API_URL, withRoleAuth } from "./api";
import { savedFetch, type OfflineRole } from "./offlineStore";

/*
|--------------------------------------------------------------------------
| UNIFIED QUERY FILTER HOOK (Plan C Task 6)
|--------------------------------------------------------------------------
|
| One React hook for every filtered list, export, and audience preview.
| Syncs the filter spec to the URL (?f=<base64url>&sort=&page=), loads
| scoped options from /api/q/:registry/options, and caches the last good
| response in IndexedDB via savedFetch so offline views show:
|   "Showing saved results from <time>"
| and disable export/send actions while offline.
|
*/

export type FilterOp = "in" | "notIn" | "between" | "isEmpty" | "notEmpty" | "eq" | "text";

export type Clause = {
  dim: string;
  op: FilterOp;
  values?: unknown[];
  from?: string | number;
  to?: string | number;
  stale?: boolean;
};

export type FilterSpec = {
  all: Clause[];
  any: Clause[][];
  not: Clause[];
};

export type Preset = {
  id: string;
  label: string;
  spec: FilterSpec;
  chip?: boolean;
};

export type OptionValue = {
  id: string;
  label: string;
  count: number;
};

export type QueryState<Row> = {
  rows: Row[];
  total: number;
  page: number;
  size: number;
  loading: boolean;
  error: string | null;
  asOf: string | null;
  fromCache: boolean;
  savedAt: string | null;
};

export type UseQueryFilterOptions = {
  role?: OfflineRole;
  presets?: Preset[];
  remember?: boolean;
  defaultSort?: string;
  pageSize?: number;
  enabled?: boolean;
  /** Optional extra base clauses always merged into every query. */
  baseClauses?: Clause[];
};

export const EMPTY_FILTER_SPEC: FilterSpec = { all: [], any: [], not: [] };

export function isEmptySpec(spec: FilterSpec): boolean {
  return spec.all.length === 0 && spec.any.length === 0 && spec.not.length === 0;
}

function stripStale(c: Clause): Clause {
  const out: Clause = { dim: c.dim, op: c.op };
  if (c.values !== undefined) out.values = c.values;
  if (c.from !== undefined) out.from = c.from;
  if (c.to !== undefined) out.to = c.to;
  return out;
}

export function encodeSpec(spec: FilterSpec): string {
  if (isEmptySpec(spec)) return "";
  const clean: FilterSpec = {
    all: spec.all.map(stripStale),
    any: spec.any.map((g) => g.map(stripStale)),
    not: spec.not.map(stripStale),
  };
  const json = JSON.stringify(clean);
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeSpec(raw: string | null | undefined): FilterSpec {
  if (!raw) return { all: [], any: [], not: [] };
  try {
    const padded = raw.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((raw.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<FilterSpec>;
    if (!parsed || typeof parsed !== "object") return { all: [], any: [], not: [] };
    return {
      all: Array.isArray(parsed.all) ? parsed.all : [],
      any: Array.isArray(parsed.any) ? parsed.any : [],
      not: Array.isArray(parsed.not) ? parsed.not : [],
    };
  } catch {
    return { all: [], any: [], not: [] };
  }
}

export function specsEqual(a: FilterSpec, b: FilterSpec): boolean {
  return encodeSpec(a) === encodeSpec(b);
}

function detectRole(explicit?: OfflineRole): OfflineRole {
  if (explicit) return explicit;
  const order: OfflineRole[] = ["coordinator", "director", "supervisor", "admin", "student"];
  for (const r of order) {
    try {
      if (localStorage.getItem(`${r}_token`)) return r;
    } catch {
      /* ignore */
    }
  }
  return "coordinator";
}

function readRemembered(key: string): string {
  try {
    return sessionStorage.getItem(key) || "";
  } catch {
    return "";
  }
}

function writeRemembered(key: string, encoded: string): void {
  try {
    if (encoded) sessionStorage.setItem(key, encoded);
    else sessionStorage.removeItem(key);
  } catch {
    /* private mode */
  }
}

export function useQueryFilter<Row = Record<string, unknown>>(
  registry: string,
  opts: UseQueryFilterOptions = {}
) {
  const {
    role: explicitRole,
    presets = [],
    remember = false,
    defaultSort = "",
    pageSize = 25,
    enabled = true,
    baseClauses = [],
  } = opts;

  const role = detectRole(explicitRole);
  const rememberKey = `inb_qf_${registry}`;
  const [searchParams, setSearchParams] = useSearchParams();

  const rawF = searchParams.get("f") ?? (remember ? readRemembered(rememberKey) : "");
  const spec = useMemo(() => decodeSpec(rawF), [rawF]);
  const sort = searchParams.get("sort") || defaultSort;
  const page = Math.max(1, Number.parseInt(searchParams.get("page") || "1", 10) || 1);

  const effectiveSpec = useMemo<FilterSpec>(() => {
    if (baseClauses.length === 0) return spec;
    return {
      all: [...baseClauses, ...spec.all],
      any: spec.any,
      not: spec.not,
    };
  }, [baseClauses, spec]);

  const effectiveEncoded = useMemo(() => encodeSpec(effectiveSpec), [effectiveSpec]);

  const [reloadTick, setReloadTick] = useState(0);
  const currentReqKey = `${registry}|${role}|${effectiveEncoded}|${sort}|${page}|${pageSize}|${reloadTick}`;
  const [queryData, setQueryData] = useState<QueryState<Row> & { reqKey: string }>({
    reqKey: "",
    rows: [],
    total: 0,
    page,
    size: pageSize,
    loading: enabled,
    error: null,
    asOf: null,
    fromCache: false,
    savedAt: null,
  });

  const query = useMemo<QueryState<Row>>(
    () => ({
      rows: queryData.rows,
      total: queryData.total,
      page: queryData.page,
      size: queryData.size,
      loading: enabled && queryData.reqKey !== currentReqKey,
      error: queryData.reqKey === currentReqKey ? queryData.error : null,
      asOf: queryData.asOf,
      fromCache: queryData.fromCache,
      savedAt: queryData.savedAt,
    }),
    [queryData, enabled, currentReqKey]
  );

  const [optionsMap, setOptionsMap] = useState<Record<string, { values: OptionValue[]; loading: boolean }>>({});
  const optionsReqKeyRef = useRef<Record<string, string>>({});

  const updateUrl = useCallback(
    (next: { spec?: FilterSpec; sort?: string; page?: number }) => {
      setSearchParams(
        (prev) => {
          const copy = new URLSearchParams(prev);
          if (next.spec !== undefined) {
            const encoded = encodeSpec(next.spec);
            if (encoded) copy.set("f", encoded);
            else copy.delete("f");
            if (remember) writeRemembered(rememberKey, encoded);
          }
          if (next.sort !== undefined) {
            if (next.sort && next.sort !== defaultSort) copy.set("sort", next.sort);
            else copy.delete("sort");
          }
          if (next.page !== undefined) {
            if (next.page > 1) copy.set("page", String(next.page));
            else copy.delete("page");
          }
          return copy;
        },
        { replace: true }
      );
    },
    [setSearchParams, remember, rememberKey, defaultSort]
  );

  const setSpec = useCallback(
    (next: FilterSpec) => {
      updateUrl({ spec: next, page: 1 });
    },
    [updateUrl]
  );

  const setClause = useCallback(
    (clause: Clause, group: "all" | "not" = "all") => {
      const list = group === "not" ? spec.not : spec.all;
      const filtered = list.filter((c) => c.dim !== clause.dim);
      const nextList = [...filtered, clause];
      const next: FilterSpec =
        group === "not"
          ? { ...spec, not: nextList }
          : { ...spec, all: nextList };
      updateUrl({ spec: next, page: 1 });
    },
    [spec, updateUrl]
  );

  const removeClause = useCallback(
    (dim: string, group?: "all" | "not") => {
      const next: FilterSpec = {
        all: !group || group === "all" ? spec.all.filter((c) => c.dim !== dim) : spec.all,
        any: spec.any,
        not: !group || group === "not" ? spec.not.filter((c) => c.dim !== dim) : spec.not,
      };
      updateUrl({ spec: next, page: 1 });
    },
    [spec, updateUrl]
  );

  const applyPreset = useCallback(
    (preset: Preset) => {
      updateUrl({ spec: preset.spec, page: 1 });
    },
    [updateUrl]
  );

  const clear = useCallback(() => {
    updateUrl({ spec: EMPTY_FILTER_SPEC, page: 1 });
  }, [updateUrl]);

  const setPage = useCallback(
    (nextPage: number) => {
      updateUrl({ page: Math.max(1, nextPage) });
    },
    [updateUrl]
  );

  const setSort = useCallback(
    (nextSort: string) => {
      updateUrl({ sort: nextSort, page: 1 });
    },
    [updateUrl]
  );

  const refresh = useCallback(() => {
    setReloadTick((t) => t + 1);
  }, []);

  // Main query fetch with offline cache fallback via savedFetch
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const qs = new URLSearchParams();
    if (effectiveEncoded) qs.set("f", effectiveEncoded);
    if (sort) qs.set("sort", sort);
    qs.set("page", String(page));
    qs.set("size", String(pageSize));
    const url = `${API_URL}/api/q/${encodeURIComponent(registry)}?${qs.toString()}`;
    const cacheName = `qf:${registry}:${effectiveEncoded || "all"}:${sort || "default"}:${page}:${pageSize}`;

    savedFetch(role, cacheName, url, withRoleAuth(role))
      .then(async (res) => {
        const savedAt = res.headers.get("X-Saved-At");
        const body = (await res.json().catch(() => ({}))) as {
          rows?: Row[];
          total?: number;
          page?: number;
          size?: number;
          asOf?: string | null;
          error?: string;
        };
        if (cancelled) return;
        if (!res.ok) {
          setQueryData((prev) => ({
            ...prev,
            reqKey: currentReqKey,
            loading: false,
            error: body.error || `Request failed (${res.status})`,
            fromCache: false,
            savedAt: null,
          }));
          return;
        }
        setQueryData({
          reqKey: currentReqKey,
          rows: Array.isArray(body.rows) ? body.rows : [],
          total: typeof body.total === "number" ? body.total : 0,
          page: typeof body.page === "number" ? body.page : page,
          size: typeof body.size === "number" ? body.size : pageSize,
          loading: false,
          error: null,
          asOf: body.asOf ?? null,
          fromCache: Boolean(savedAt),
          savedAt: savedAt ?? null,
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setQueryData((prev) => ({
          ...prev,
          reqKey: currentReqKey,
          loading: false,
          error: err instanceof Error ? err.message : "Could not load records.",
        }));
      });

    return () => {
      cancelled = true;
    };
  }, [registry, role, effectiveEncoded, sort, page, pageSize, enabled, reloadTick, currentReqKey]);

  // Scoped option loader per dimension
  const loadOptions = useCallback(
    (dim: string) => {
      const reqKey = `${registry}:${dim}:${effectiveEncoded}`;
      if (optionsReqKeyRef.current[dim] === reqKey) return;
      optionsReqKeyRef.current[dim] = reqKey;

      setOptionsMap((prev) => ({
        ...prev,
        [dim]: { values: prev[dim]?.values ?? [], loading: true },
      }));

      const qs = new URLSearchParams({ dim });
      if (effectiveEncoded) qs.set("f", effectiveEncoded);
      const url = `${API_URL}/api/q/${encodeURIComponent(registry)}/options?${qs.toString()}`;
      const cacheName = `qf-opt:${registry}:${dim}:${effectiveEncoded || "all"}`;

      savedFetch(role, cacheName, url, withRoleAuth(role))
        .then(async (res) => {
          if (!res.ok) return;
          const body = (await res.json().catch(() => ({}))) as { values?: OptionValue[] };
          if (optionsReqKeyRef.current[dim] !== reqKey) return;
          setOptionsMap((prev) => ({
            ...prev,
            [dim]: { values: Array.isArray(body.values) ? body.values : [], loading: false },
          }));
        })
        .catch(() => {
          if (optionsReqKeyRef.current[dim] !== reqKey) return;
          setOptionsMap((prev) => ({
            ...prev,
            [dim]: { values: prev[dim]?.values ?? [], loading: false },
          }));
        });
    },
    [registry, role, effectiveEncoded]
  );

  const options = useCallback(
    (dim: string) => {
      const entry = optionsMap[dim];
      return {
        values: entry?.values ?? [],
        loading: entry?.loading ?? false,
        load: () => loadOptions(dim),
      };
    },
    [optionsMap, loadOptions]
  );

  // Export on the engine (disabled when offline / fromCache)
  const [exporting, setExporting] = useState(false);
  const exportData = useCallback(
    async (format: "csv" | "xlsx", columns?: string[]): Promise<void> => {
      if (query.fromCache || exporting) return;
      setExporting(true);
      try {
        const res = await fetch(
          `${API_URL}/api/q/${encodeURIComponent(registry)}/export`,
          withRoleAuth(role, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ f: effectiveEncoded || undefined, format, columns }),
          })
        );
        if (!res.ok) {
          const err = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(err.error || `Export failed (${res.status})`);
        }
        const created = (await res.json()) as { downloadUrl?: string; filename?: string };
        if (created.downloadUrl) {
          const dlRes = await fetch(`${API_URL}${created.downloadUrl}`, withRoleAuth(role));
          if (!dlRes.ok) throw new Error(`Download failed (${dlRes.status})`);
          const blob = await dlRes.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = created.filename || `${registry}.${format}`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
        }
      } finally {
        setExporting(false);
      }
    },
    [registry, role, effectiveEncoded, query.fromCache, exporting]
  );

  const activeCount = spec.all.length + spec.not.length + spec.any.length;

  return {
    registry,
    spec,
    setSpec,
    setClause,
    removeClause,
    applyPreset,
    clear,
    presets,
    query,
    options,
    page,
    setPage,
    sort,
    setSort,
    refresh,
    exportData,
    exporting,
    activeCount,
  };
}

export type QueryFilterHandle<Row = Record<string, unknown>> = ReturnType<typeof useQueryFilter<Row>>;
