import type { Pool } from "pg";
import { supervisorInScope, traineeInScope, type Scope } from "../auth/scope";

/*
|--------------------------------------------------------------------------
| READ-ONLY "VIEW AS" IMPERSONATION (Plan D, Task 6; decision D-21)
|--------------------------------------------------------------------------
|
| Coordinators and the OJT Director may view the portal as a trainee or
| supervisor inside their own scope, strictly read-only, for 15 minutes,
| with a required reason and every request audited (`view_as_request`).
| The IT Administrator can never impersonate anyone (403).
|
*/

export type ViewAsTargetKind = "student" | "supervisor";

export type ActiveImpersonation = {
  id: string;
  actor_role: "coordinator" | "director";
  actor_id: string;
  target_kind: ViewAsTargetKind;
  target_id: string;
  target_name: string;
};

export async function startImpersonation(
  pool: Pool,
  input: {
    actorRole: "coordinator" | "director";
    actorId: string;
    targetKind: ViewAsTargetKind;
    targetId: string;
    reason: string;
    scope: Scope;
  }
): Promise<{
  id: string;
  targetKind: ViewAsTargetKind;
  targetId: string;
  targetName: string;
  authVersion: number;
  expiresAt: string;
}> {
  const reason = input.reason.trim();
  if (reason.length < 5 || reason.length > 300) {
    throw Object.assign(new Error("Please enter a reason (5 to 300 characters)."), { status: 400 });
  }
  const targetId = input.targetId.trim();
  if (!targetId) {
    throw Object.assign(new Error("targetId is required."), { status: 400 });
  }

  const inScope =
    input.targetKind === "student"
      ? await traineeInScope(pool, input.scope, targetId)
      : await supervisorInScope(pool, input.scope, targetId);
  if (!inScope) {
    throw Object.assign(new Error("Account not found."), { status: 404 });
  }

  const table = input.targetKind === "student" ? "students" : "supervisors";
  const idCol = input.targetKind === "student" ? "student_id" : "supervisor_id";
  const targetRow = (
    await pool.query<{ name: string; is_active: boolean; auth_version: number }>(
      `SELECT name, is_active, auth_version FROM ${table} WHERE ${idCol} = $1`,
      [targetId]
    )
  ).rows[0];
  if (!targetRow || targetRow.is_active === false) {
    throw Object.assign(new Error("Account not found."), { status: 404 });
  }

  const created = (
    await pool.query<{ id: string; expires_at: string }>(
      `INSERT INTO impersonations (actor_role, actor_id, target_kind, target_id, target_name, reason, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW() + INTERVAL '15 minutes')
       RETURNING id, expires_at`,
      [input.actorRole, input.actorId, input.targetKind, targetId, targetRow.name, reason]
    )
  ).rows[0];

  await pool.query(
    `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
     VALUES ($1, $2, 'view_as.start', $3, $4, $5::jsonb)`,
    [
      input.actorRole,
      input.actorId,
      input.targetKind,
      targetId,
      JSON.stringify({ impersonation_id: created.id, reason }),
    ]
  );

  return {
    id: created.id,
    targetKind: input.targetKind,
    targetId,
    targetName: targetRow.name,
    authVersion: Number(targetRow.auth_version ?? 0),
    expiresAt: created.expires_at,
  };
}

export async function activeImpersonation(pool: Pool, id: string): Promise<ActiveImpersonation | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const row = (
    await pool.query<ActiveImpersonation>(
      `SELECT id, actor_role, actor_id, target_kind, target_id, target_name
       FROM impersonations
       WHERE id = $1 AND ended_at IS NULL AND expires_at > NOW()`,
      [id]
    )
  ).rows[0];
  return row ?? null;
}

export async function auditImpersonationRequest(
  pool: Pool,
  imp: ActiveImpersonation,
  method: string,
  reqPath: string
): Promise<void> {
  await pool.query(
    `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
     VALUES ($1, $2, 'view_as_request', $3, $4, $5::jsonb)`,
    [
      imp.actor_role,
      imp.actor_id,
      imp.target_kind,
      imp.target_id,
      JSON.stringify({ impersonation_id: imp.id, method, path: reqPath }),
    ]
  );
}

export async function endImpersonation(
  pool: Pool,
  id: string,
  actorRole: "coordinator" | "director",
  actorId: string
): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
  const res = await pool.query<{ target_kind: string; target_id: string }>(
    `UPDATE impersonations
     SET ended_at = NOW()
     WHERE id = $1 AND ended_at IS NULL
     RETURNING target_kind, target_id`,
    [id]
  );
  if ((res.rowCount ?? 0) === 0) return false;
  const row = res.rows[0];
  await pool.query(
    `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
     VALUES ($1, $2, 'view_as.end', $3, $4, $5::jsonb)`,
    [actorRole, actorId, row.target_kind, row.target_id, JSON.stringify({ impersonation_id: id })]
  );
  return true;
}
