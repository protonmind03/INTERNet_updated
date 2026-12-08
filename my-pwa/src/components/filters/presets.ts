import type { Preset } from "../../lib/useQueryFilter";

/*
|--------------------------------------------------------------------------
| PORTAL FILTER PRESETS (Plan C Task 8 — C3 Instructor & C4 Coordinator)
|--------------------------------------------------------------------------
|
| Every preset is a standard FilterSpec executed server-side by /api/q/:registry
| within the caller's Plan B scope. Trainee-visible labels always use
| "Needs support" (never "at risk" or "failing").
|
*/

/** C3: Instructor quick-filter chips. */
export const INSTRUCTOR_TRAINEE_PRESETS: Preset[] = [
  {
    id: "needs_support",
    label: "Needs support",
    chip: true,
    spec: { all: [{ dim: "needs_support", op: "eq", values: [true] }], any: [], not: [] },
  },
  {
    id: "behind_schedule",
    label: "Behind schedule",
    chip: true,
    spec: { all: [{ dim: "pace_delta_pct", op: "between", to: -15 }], any: [], not: [] },
  },
  {
    id: "no_journal",
    label: "No journal this week",
    chip: true,
    spec: { all: [{ dim: "weeks_without_journal", op: "between", from: 1 }], any: [], not: [] },
  },
  {
    id: "missing_requirements",
    label: "Missing requirements",
    chip: true,
    spec: { all: [{ dim: "docs_missing", op: "between", from: 1 }], any: [], not: [] },
  },
  {
    id: "pending_review",
    label: "Pending my review",
    chip: true,
    spec: { all: [{ dim: "docs_pending", op: "between", from: 1 }], any: [], not: [] },
  },
  {
    id: "eval_pending",
    label: "Evaluation pending",
    chip: true,
    spec: { all: [{ dim: "evaluation_status", op: "isEmpty" }], any: [], not: [] },
  },
  {
    id: "inactive_7d",
    label: "Inactive 7+ days",
    chip: true,
    spec: { all: [{ dim: "missing_dtr_streak", op: "between", from: 7 }], any: [], not: [] },
  },
];

/** C4: Coordinator trainee presets. */
export const COORDINATOR_TRAINEE_PRESETS: Preset[] = [
  {
    id: "deployed",
    label: "Currently on OJT",
    chip: true,
    spec: { all: [{ dim: "deployment_status", op: "in", values: ["deployed", "active"] }], any: [], not: [] },
  },
  {
    id: "unplaced",
    label: "Unplaced",
    chip: true,
    spec: { all: [{ dim: "deployment_status", op: "in", values: ["unassigned", "pending", "seeking"] }], any: [], not: [] },
  },
  {
    id: "needs_support",
    label: "Needs support",
    chip: true,
    spec: { all: [{ dim: "needs_support", op: "eq", values: [true] }], any: [], not: [] },
  },
  {
    id: "near_completion",
    label: "Near completion (75–99%)",
    chip: true,
    spec: { all: [{ dim: "hours_band", op: "in", values: ["75-99"] }], any: [], not: [] },
  },
  {
    id: "completed",
    label: "Completed (100%)",
    chip: true,
    spec: { all: [{ dim: "hours_band", op: "in", values: ["100"] }], any: [], not: [] },
  },
  {
    id: "pending_docs",
    label: "Pending documents",
    chip: true,
    spec: { all: [{ dim: "docs_pending", op: "between", from: 1 }], any: [], not: [] },
  },
  {
    id: "rejected_docs",
    label: "Rejected documents",
    chip: true,
    spec: { all: [{ dim: "docs_rejected", op: "between", from: 1 }], any: [], not: [] },
  },
];

/** C4: Coordinator company presets. */
export const COORDINATOR_COMPANY_PRESETS: Preset[] = [
  {
    id: "active_companies",
    label: "Active agencies",
    chip: true,
    spec: { all: [{ dim: "is_active", op: "eq", values: [true] }], any: [], not: [] },
  },
  {
    id: "moa_expiring_60d",
    label: "MOA expiring ≤ 60 days",
    chip: true,
    spec: {
      all: [
        {
          dim: "moa_expiry",
          op: "between",
          from: new Date().toISOString().slice(0, 10),
          to: new Date(Date.now() + 60 * 86400_000).toISOString().slice(0, 10),
        },
      ],
      any: [],
      not: [],
    },
  },
];

/** C4: Coordinator supervisor presets. */
export const COORDINATOR_SUPERVISOR_PRESETS: Preset[] = [
  {
    id: "owes_eval",
    label: "Owes evaluation",
    chip: true,
    spec: { all: [{ dim: "owes_evaluation", op: "eq", values: [true] }], any: [], not: [] },
  },
  {
    id: "incomplete_profile",
    label: "Incomplete profile",
    chip: true,
    spec: { all: [{ dim: "profile_incomplete", op: "eq", values: [true] }], any: [], not: [] },
  },
];
