import type express from "express";
import type { Pool } from "pg";
import { loadGrants, type AccountKind, type Grant } from "../auth/grants";
import { logger } from "../services/logger";

/*
|--------------------------------------------------------------------------
| WHICH ROLES A PERSON HOLDS, AND ACTING AS ONE (Plan B Task 6, design B §7)
|--------------------------------------------------------------------------
|
| A faculty account (a row of coordinators) may hold a coordinator grant, an
| instructor grant, or both. The token it holds says which role it acts in
| (activeRole); this switches it, and only to a role with a live grant:
|
|   GET  /api/me/roles          the live grants, the distinct roles, the active one
|   POST /api/me/active-role    {role}: a new token for that role, or 403
|
| The switch is audited (role_switch). The old token stays valid until it
| expires or is signed out, as after a password change; both are the same
| account, and every request reads its grants fresh.
|
*/

type Authed = express.Request & { auth?: { role: string; id: string; activeRole?: string; accountKind?: string } };

type Dependencies = {
  pool: Pool;
  /** Every signed-in account, whatever it acts as. */
  requireAnyone: express.RequestHandler;
  /** A token for the faculty account acting as `activeRole`. */
  signFacultyToken: (id: string, authVersion: number, activeRole: string) => string;
};

const KIND: Record<string, AccountKind | undefined> = { coordinator: "faculty", director: "director", admin: "admin" };

/**
 * The role a faculty account starts in when it signs in: coordinator when it
 * holds a live coordinator grant, else instructor when it holds a live
 * instructor grant, else none: an account with no live grant has no role and
 * does not sign in (null).
 */
export async function signInRole(pool: Pick<Pool, "query">, accountId: string): Promise<"coordinator" | "instructor" | null> {
  const grants = await loadGrants(pool, "faculty", accountId);
  if (grants.some((grant) => grant.role === "coordinator")) return "coordinator";
  if (grants.some((grant) => grant.role === "instructor")) return "instructor";
  return null;
}

export function registerRoleRoutes(app: express.Express, deps: Dependencies): void {
  const { pool, requireAnyone, signFacultyToken } = deps;

  async function rolesOf(auth: NonNullable<Authed["auth"]>): Promise<{ grants: Grant[]; roles: string[] }> {
    const kind = KIND[auth.role];
    if (!kind) return { grants: [], roles: [auth.role] };
    const grants = await loadGrants(pool, kind, auth.id);
    return { grants, roles: [...new Set(grants.map((grant) => grant.role))] };
  }

  app.get("/api/me/roles", requireAnyone, async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      const { grants, roles } = await rolesOf(auth);
      return res.json({ grants, roles, active: auth.activeRole ?? auth.role });
    } catch (err) {
      logger.error({ err }, "loading a person's roles failed");
      return res.status(500).json({ message: "Failed to load your roles." });
    }
  });

  app.post("/api/me/active-role", requireAnyone, async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      const wanted = typeof req.body?.role === "string" ? req.body.role : "";
      const { roles } = await rolesOf(auth);
      // Only a faculty account switches: a coordinator or an instructor, with a live grant for the role.
      if (auth.role !== "coordinator" || !["coordinator", "instructor"].includes(wanted) || !roles.includes(wanted)) {
        return res.status(403).json({ message: "You do not hold that role." });
      }
      const account = await pool.query<{ auth_version: number }>(
        `SELECT auth_version FROM coordinators WHERE coordinator_id = $1 AND is_active = TRUE`,
        [auth.id]
      );
      if (account.rows.length === 0) return res.status(403).json({ message: "You do not hold that role." });
      await pool.query(
        `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
         VALUES ('coordinator', $1, 'role_switch', 'account', $1, $2)`,
        [auth.id, JSON.stringify({ from: auth.activeRole ?? auth.role, to: wanted })]
      );
      return res.json({
        message: wanted === "instructor" ? "You are now acting as an instructor." : "You are now acting as a coordinator.",
        active: wanted,
        token: signFacultyToken(auth.id, Number(account.rows[0].auth_version), wanted),
      });
    } catch (err) {
      logger.error({ err }, "switching a person's role failed");
      return res.status(500).json({ message: "Failed to switch your role." });
    }
  });
}
