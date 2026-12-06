/*
|--------------------------------------------------------------------------
| A COMPANY'S PROFILE FIELDS (Plan B Task 9, migration 099)
|--------------------------------------------------------------------------
|
| Accreditation, where the company is, what it gives its interns and what
| they should know about the place: the details the placement forms print.
| A company is added or edited with the rest of its record
| (routes/extensions.ts); what the request leaves out is kept as it is, what
| it sends is saved as sent, so a field can be cleared.
|
*/

export const ACCREDITATION_STATUSES = ["not_accredited", "pending", "accredited", "lapsed"] as const;

/** The SELECT list for these fields, with the company's alias. */
export const companyProfileColumns = (alias: string) =>
  `${alias}.accreditation_status, TO_CHAR(${alias}.accredited_on, 'YYYY-MM-DD') AS accredited_on,
   TO_CHAR(${alias}.accreditation_expires, 'YYYY-MM-DD') AS accreditation_expires,
   ${alias}.municipality, ${alias}.province, ${alias}.allowances, ${alias}.safety_notes, ${alias}.working_hours`;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const given = (input: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(input, key);

export type CompanyProfile = Record<string, string | null>;

/** The profile fields of a request body: only those it names, checked; or why one is refused. */
export function readCompanyProfile(body: unknown): { profile: CompanyProfile } | { problem: string } {
  const input = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const profile: CompanyProfile = {};

  const words = (key: string, label: string, max: number): string | null => {
    if (!given(input, key)) return null;
    const value = input[key];
    if (value !== null && typeof value !== "string") return `${label} must be text.`;
    const trimmed = (value ?? "").trim();
    if (trimmed.length > max) return `${label} is at most ${max} characters.`;
    profile[key] = trimmed || null;
    return null;
  };
  const date = (key: string, label: string): string | null => {
    if (!given(input, key)) return null;
    const value = input[key];
    if (value === null || value === "") {
      profile[key] = null;
      return null;
    }
    if (typeof value !== "string" || !DATE_PATTERN.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
      return `${label} must be written as YYYY-MM-DD.`;
    }
    profile[key] = value;
    return null;
  };

  if (given(input, "accreditation_status")) {
    if (!(ACCREDITATION_STATUSES as readonly unknown[]).includes(input.accreditation_status)) {
      return { problem: "Accreditation is not accredited, pending, accredited or lapsed." };
    }
    profile.accreditation_status = input.accreditation_status as string;
  }
  const problem = [
    date("accredited_on", "The accreditation date"),
    date("accreditation_expires", "The accreditation expiry"),
    words("municipality", "The municipality", 120),
    words("province", "The province", 120),
    words("allowances", "Allowances", 1000),
    words("safety_notes", "Safety notes", 1000),
    words("working_hours", "Working hours", 200),
  ].find((one) => one !== null);
  if (problem) return { problem };
  const from = profile.accredited_on;
  const to = profile.accreditation_expires;
  if (from && to && to < from) return { problem: "The accreditation cannot expire before it starts." };
  return { profile };
}

/**
 * SET clauses for the fields read, with their values: `first` is the number
 * of the first placeholder to use. Fields not read are not touched.
 */
export function companyProfileSet(profile: CompanyProfile, first: number): { sets: string[]; values: Array<string | null> } {
  const sets: string[] = [];
  const values: Array<string | null> = [];
  for (const [column, value] of Object.entries(profile)) {
    values.push(value);
    sets.push(`${column} = $${first + values.length - 1}`);
  }
  return { sets, values };
}
