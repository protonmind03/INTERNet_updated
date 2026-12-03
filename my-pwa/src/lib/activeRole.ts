import type { SessionRole } from "./session";

/*
|--------------------------------------------------------------------------
| THE ROLE A SIGNED-IN PERSON ACTS IN (Plan B Task 6)
|--------------------------------------------------------------------------
|
| A faculty account is stored as the "coordinator" session, whichever role it
| acts in; its token says which (activeRole: "coordinator" or "instructor").
| The server decides what each role may do; this only chooses which portal to
| show, so a token that cannot be read counts as the account's own role.
|
*/

/** The role the stored token acts in, for a session role. */
export function activeRoleOf(role: SessionRole): string {
  try {
    const token = localStorage.getItem(`${role}_token`);
    const payload = token?.split(".")[1];
    if (!payload) return role;
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(payload.length / 4) * 4, "="));
    const claims = JSON.parse(json) as { activeRole?: unknown };
    return typeof claims.activeRole === "string" ? claims.activeRole : role;
  } catch {
    return role;
  }
}

/** True when the signed-in faculty account is acting as a Subject Instructor. */
export function actsAsInstructor(): boolean {
  return activeRoleOf("coordinator") === "instructor";
}
