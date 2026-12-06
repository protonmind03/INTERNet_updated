import { PRIVACY_NOTICE } from "./privacy";

/*
|--------------------------------------------------------------------------
| SUPERVISOR PROFILE: COMPLETENESS, AND WHAT STOPS A SIGNATURE
|--------------------------------------------------------------------------
|
| Design B section 8. The meter counts the Required fields and the
| Coordinator-Verified ones, and nothing else: the Optional-Deferred fields
| (position, e-signature specimen, capacity, schedule, ...) never lower it.
| What an Optional-Deferred field does is block one action, and the route
| for that action says exactly which field is missing (signingBlockers).
|
|   Required              name, email, company, privacy consent
|   Coordinator-Verified  signing authority (can_sign with the reference of
|                         the designation letter), valid ID seen, orientation
|                         date, MOA reference, verification status "verified"
|
*/

export type Verification = "unverified" | "verified" | "suspended";

/** The facts of a supervisor's row that completeness and signing read. */
export type SupervisorFacts = {
  name: string | null;
  email: string | null;
  company: string | null;
  company_id: number | null;
  privacy_consent_version: string | null;
  can_sign: boolean;
  authority_ref: string | null;
  valid_id_checked_on: string | Date | null;
  orientation_on: string | Date | null;
  moa_reference: string | null;
  verification_status: Verification | string;
  job_title: string | null;
  esignature_path: string | null;
};

/** The columns completeness() reads, for a SELECT from supervisors. */
export const FACT_COLUMNS =
  "name, email, company, company_id, privacy_consent_version, can_sign, authority_ref, valid_id_checked_on, orientation_on, moa_reference, verification_status, job_title, esignature_path";

/** Who fills a field: the supervisor on their own profile, or the coordinator (Plan B Task 10, fix round 1). */
export type FilledBy = "you" | "coordinator";
export type Missing = { field: string; label: string; blocks: string[]; by: FilledBy };

const filled = (value: unknown) => (typeof value === "string" ? value.trim() !== "" : value !== null && value !== undefined);

const CHECKS: Array<{ field: string; label: string; blocks: string[]; by: FilledBy; ok: (s: SupervisorFacts) => boolean }> = [
  { field: "name", by: "you", label: "Full name", blocks: ["registration"], ok: (s) => filled(s.name) },
  { field: "email", by: "you", label: "Official email", blocks: ["registration"], ok: (s) => filled(s.email) },
  { field: "company", by: "coordinator", label: "Company", blocks: ["registration"], ok: (s) => filled(s.company) || filled(s.company_id) },
  {
    field: "privacy_consent",
    by: "you",
    label: "Privacy consent",
    blocks: ["everything"],
    ok: (s) => s.privacy_consent_version === PRIVACY_NOTICE.version,
  },
  {
    field: "signing_authority",
    by: "coordinator",
    label: "Signing authority",
    blocks: ["dtr_certification", "fm13"],
    ok: (s) => s.can_sign === true && filled(s.authority_ref),
  },
  { field: "valid_id", by: "coordinator", label: "Valid ID seen", blocks: ["verification"], ok: (s) => filled(s.valid_id_checked_on) },
  { field: "orientation", by: "coordinator", label: "Orientation date", blocks: [], ok: (s) => filled(s.orientation_on) },
  { field: "moa_reference", by: "coordinator", label: "MOA reference", blocks: [], ok: (s) => filled(s.moa_reference) },
  { field: "verification", by: "coordinator", label: "Verified by the coordinator", blocks: [], ok: (s) => s.verification_status === "verified" },
];

/**
 * How complete the profile is, and exactly which Required or Coordinator-Verified
 * fields are missing, each with what it blocks. A suspended supervisor's
 * verification blocks every approval.
 */
export function completeness(supervisor: SupervisorFacts): { percent: number; missing: Missing[] } {
  const missing: Missing[] = [];
  for (const check of CHECKS) {
    if (check.ok(supervisor)) continue;
    const blocks = check.field === "verification" && supervisor.verification_status === "suspended" ? ["approvals"] : check.blocks;
    missing.push({ field: check.field, label: check.label, blocks: [...blocks], by: check.by });
  }
  return { percent: Math.round(((CHECKS.length - missing.length) / CHECKS.length) * 100), missing };
}

export type Signing = "dtr" | "fm13";

/**
 * What stops this supervisor from signing, in words for them: empty when
 * nothing does. A suspended supervisor approves nothing; a DTR needs the
 * signing authority; FM-13 needs that, a position and the e-signature specimen.
 */
export function signingBlockers(supervisor: SupervisorFacts, signing: Signing): string[] {
  if (supervisor.verification_status === "suspended") {
    return ["Your account is suspended, so you cannot approve or sign anything. Ask the OJT coordinator."];
  }
  const out: string[] = [];
  if (supervisor.can_sign !== true) {
    out.push("The OJT coordinator has not confirmed your signing authority yet.");
  }
  if (signing === "fm13") {
    if (!filled(supervisor.job_title)) out.push("Add your position on your profile.");
    if (!filled(supervisor.esignature_path)) out.push("Add your signature on your profile.");
  }
  return out;
}

/** The message a refused signature answers with: the reasons, one sentence. */
export function signingRefusal(blockers: string[], what: string): string {
  return `You cannot ${what} yet. ${blockers.join(" ")}`;
}

/**
 * What a suspended supervisor may still write: their own account (profile,
 * password, signature, notification and push choices, sign-out) and a message
 * to the coordinator. Every other write is an approval or a record of the
 * work, and waits for the coordinator.
 */
const SUSPENDED_MAY = [
  /^\/api\/supervisors\/[^/]+\/(profile|password|signature)$/,
  /^\/api\/me(\/|$)/,
  /^\/api\/notification-preferences(\/|$)/,
  /^\/api\/push(-|\/|$)/,
  /^\/api\/messages(\/|$)/,
  /^\/api\/logout$/,
  /^\/api\/auth(\/|$)/,
];

export function suspendedMayWrite(method: string, path: string): boolean {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  return SUSPENDED_MAY.some((pattern) => pattern.test(path));
}
