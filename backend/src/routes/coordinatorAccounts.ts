/*
| The coordinator sign-in, and managing student and supervisor accounts.
|
| G-4: cut out of server.ts unchanged. server.ts calls registerCoordinatorAccountRoutes at
| the same point in its route order as before.
*/
import type { Express } from "express";
import type { ServerDeps, AuthedRequest } from "../server";
import type express from "express";
import jwt from "jsonwebtoken";
import { concernScopeCondition, currentScope, placementInScope, scopeCondition, supervisorInScope, supervisorScopeSql, traineeScopeSql } from "../auth/scope";
import { activeImpersonation, endImpersonation, startImpersonation, type ViewAsTargetKind } from "../ops/impersonation";
import { confirmMfa, enrolMfa, hasMfaEnabled, isAdminIpAllowed, type MfaRole, mfaStatus, verifyMfaChallenge } from "../ops/mfa";
import { isOtpForced } from "../ops/otp";
import { listSessions, revokeOwnSession } from "../ops/sessions";
import { signInRole } from "./roles";
import { loadCatalogue, requiredHoursFor, requiredHoursProblem, resolvePlacement, wholeHours } from "../services/academics";
import { campusForCreate } from "../services/campuses";
import { companyIdByName, DepartmentError, holdingText, placeSupervisor } from "../services/departments";
import { cleanId, sameId, sqlSameId } from "../services/ids";
import { applyPlacement, inTransaction, PlacementError, typedCompanyProblem } from "../services/placementService";

export function registerCoordinatorAccountRoutes(app: Express, deps: Pick<ServerDeps, "ENFORCE_PASSWORD_CHANGE" | "JWT_SECRET" | "LOGIN_LOCK_MINUTES" | "LOGIN_MAX_FAILURES" | "LOGIN_WINDOW_MINUTES" | "SESSION_INVALID" | "accountTables" | "createNotification" | "cutOffAccount" | "hashPassword" | "issueSessionToken" | "listQuery" | "loginAttemptKey" | "loginGuard" | "passwordPolicyError" | "pool" | "requireCoordinator" | "requireRole" | "strengthenPasswordHash" | "studentScope" | "syncCompletion" | "verifyPassword">): void {
  const { ENFORCE_PASSWORD_CHANGE, JWT_SECRET, LOGIN_LOCK_MINUTES, LOGIN_MAX_FAILURES, LOGIN_WINDOW_MINUTES, SESSION_INVALID, accountTables, createNotification, cutOffAccount, hashPassword, issueSessionToken, listQuery, loginAttemptKey, loginGuard, passwordPolicyError, pool, requireCoordinator, requireRole, strengthenPasswordHash, studentScope, syncCompletion, verifyPassword } = deps;

  /*
  |--------------------------------------------------------------------------
  | COORDINATOR LOGIN
  |--------------------------------------------------------------------------
  */

  /**
   * The staff sign-in (coordinator, and since Phase 1.6 the OJT Director): one
   * code path for each, with the same throttling and lockout (loginGuard),
   * the bcrypt check, the deactivated-account refusal, the hash upgrade and
   * the first-login password change. The answer names the account by role,
   * as the coordinator's always has ({ coordinator } / { director }).
   */
  function staffLogin(role: "coordinator" | "director" | "admin", words: string): express.RequestHandler {
    const { table, idColumn } = accountTables[role];
    return async (req, res) => {
      try {
        const { email, password } = req.body;

        if (!email || !password) {
          return res.status(400).json({
            message: "Email and password are required.",
          });
        }

        const result = await pool.query(
          `
        SELECT id, ${idColumn}, email, password, name, department, is_active,
               auth_version, must_change_password
        FROM ${table}
        WHERE LOWER(email) = LOWER(TRIM($1))
        `,
          [email]
        );

        const account = result.rows[0];
        if (!account || !(await verifyPassword(password, account.password))) {
          return res.status(401).json({
            message: `Invalid ${words} email or password.`,
          });
        }

        if (account.is_active === false) {
          return res.status(403).json({
            message: `This ${words} account has been deactivated.`,
          });
        }

        // Plan D Task 4: optional admin IP allow-list (empty = off).
        if (role === "admin" && !(await isAdminIpAllowed(pool, req.ip || ""))) {
          return res.status(403).json({
            message: "Administrator sign-in from this network is not allowed.",
            code: "IP_NOT_ALLOWED",
          });
        }

        await strengthenPasswordHash(role, String(account[idColumn]), password, account.password);
        delete account.password;
        account.must_change_password =
          (ENFORCE_PASSWORD_CHANGE || isOtpForced(role, String(account[idColumn]))) &&
          account.must_change_password === true;

        // Plan D Task 4 (F-15): admin and Director with MFA enabled must complete the TOTP/recovery step.
        if ((role === "admin" || role === "director") && (await hasMfaEnabled(pool, role, String(account[idColumn])))) {
          const mfaToken = jwt.sign(
            { purpose: "mfa", role, id: String(account[idColumn]), authVersion: Number(account.auth_version) },
            JWT_SECRET,
            { expiresIn: "5m" }
          );
          return res.json({ mfaRequired: true, mfaToken });
        }

        // A faculty account signs in as the role it holds (an instructor lands on the Instructor home).
        const startsAs = role === "coordinator" ? await signInRole(pool, String(account[idColumn])) : undefined;
        if (role === "coordinator" && startsAs === null) {
          return res.status(403).json({ message: "This account has no role. Ask the OJT office." });
        }
        return res.json({
          message: "Login successful!",
          [role]: account,
          must_change_password: account.must_change_password,
          token: await issueSessionToken(req, role, String(account[idColumn]), Number(account.auth_version), startsAs),
          ...(role === "coordinator" ? { active_role: startsAs } : {}),
        });
      } catch (error) {
        console.error(`${role.toUpperCase()} LOGIN ERROR:`, error);

        return res.status(500).json({
          message: `${words[0].toUpperCase()}${words.slice(1)} login failed.`,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
  }

  app.post("/api/login/coordinator", loginGuard("coordinator"), staffLogin("coordinator", "coordinator"));
  // Phase 1.6: the OJT Director's portal.
  app.post("/api/login/director", loginGuard("director"), staffLogin("director", "director"));
  // Phase 1.7: the IT administrator's portal.
  app.post("/api/login/admin", loginGuard("admin"), staffLogin("admin", "administrator"));

  // Plan D Task 4 (F-15): complete admin/Director MFA sign-in (TOTP code or one-time recovery code).
  app.post("/api/auth/mfa", async (req, res) => {
    try {
      const { mfaToken, code, recoveryCode } = req.body ?? {};
      if (typeof mfaToken !== "string" || !mfaToken) {
        return res.status(400).json({ message: "MFA token is required." });
      }
      let payload: string | jwt.JwtPayload;
      try {
        payload = jwt.verify(mfaToken, JWT_SECRET);
      } catch {
        return res.status(401).json({ message: "Your verification step expired. Please sign in again.", code: SESSION_INVALID });
      }
      if (
        typeof payload === "string" ||
        payload.purpose !== "mfa" ||
        (payload.role !== "admin" && payload.role !== "director") ||
        typeof payload.id !== "string"
      ) {
        return res.status(401).json({ message: "Invalid MFA token.", code: SESSION_INVALID });
      }
      const role: MfaRole = payload.role;
      const id = payload.id;
      const key = loginAttemptKey(role, id);

      // Check existing lockout before accepting another MFA guess.
      const locked = await pool.query<{ locked_until: Date | null }>(
        `SELECT locked_until FROM login_attempts WHERE key_hash = $1 AND locked_until > NOW()`,
        [key]
      );
      if (locked.rows[0]?.locked_until) {
        const mins = Math.max(1, Math.ceil((new Date(locked.rows[0].locked_until).getTime() - Date.now()) / 60000));
        return res.status(429).json({ message: `Too many failed verification attempts. Try again in ${mins} minute(s).` });
      }

      const check = await verifyMfaChallenge(pool, role, id, {
        code: typeof code === "string" ? code : undefined,
        recoveryCode: typeof recoveryCode === "string" ? recoveryCode : undefined,
      });
      if (!check.ok) {
        // Count wrong MFA code toward the account's login_attempts lockout.
        const state = await pool.query<{ failures: number; locked_until: Date | null }>(
          `INSERT INTO login_attempts (key_hash, window_start, failures)
         VALUES ($1, NOW(), 1)
         ON CONFLICT (key_hash) DO UPDATE SET
           failures = CASE
             WHEN login_attempts.window_start < NOW() - make_interval(mins => $2) THEN 1
             ELSE login_attempts.failures + 1 END,
           window_start = CASE
             WHEN login_attempts.window_start < NOW() - make_interval(mins => $2) THEN NOW()
             ELSE login_attempts.window_start END,
           locked_until = CASE
             WHEN (CASE WHEN login_attempts.window_start < NOW() - make_interval(mins => $2) THEN 1 ELSE login_attempts.failures + 1 END) >= $3
             THEN NOW() + make_interval(mins => $4)
             ELSE login_attempts.locked_until END
         RETURNING failures, locked_until`,
          [key, LOGIN_WINDOW_MINUTES, LOGIN_MAX_FAILURES, LOGIN_LOCK_MINUTES]
        );
        if (state.rows[0]?.locked_until && new Date(state.rows[0].locked_until).getTime() > Date.now()) {
          return res.status(429).json({ message: `Too many failed verification attempts. Try again in ${LOGIN_LOCK_MINUTES} minute(s).` });
        }
        return res.status(401).json({ message: "Invalid verification code." });
      }

      await pool.query(`DELETE FROM login_attempts WHERE key_hash = $1`, [key]);
      const { table, idColumn } = accountTables[role];
      const row = (
        await pool.query(
          `SELECT id, ${idColumn}, email, name, department, is_active, auth_version, must_change_password
         FROM ${table} WHERE ${idColumn} = $1`,
          [id]
        )
      ).rows[0];
      if (!row || row.is_active === false || Number(row.auth_version) !== Number(payload.authVersion ?? 0)) {
        return res.status(403).json({ message: "This account is unavailable or its session has expired.", code: SESSION_INVALID });
      }
      row.must_change_password = (ENFORCE_PASSWORD_CHANGE || isOtpForced(role, id)) && row.must_change_password === true;
      return res.json({
        message: "Login successful!",
        [role]: row,
        must_change_password: row.must_change_password,
        token: await issueSessionToken(req, role, id, Number(row.auth_version)),
      });
    } catch (error) {
      console.error("MFA VERIFY ERROR:", error);
      return res.status(500).json({ message: "Verification failed." });
    }
  });

  // Plan D Task 4: MFA enrolment & status for admin and Director.
  app.get("/api/me/mfa", requireRole(["admin", "director"]), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      return res.json(await mfaStatus(pool, auth.role as MfaRole, auth.id));
    } catch (error) {
      console.error("MFA STATUS ERROR:", error);
      return res.status(500).json({ message: "Failed to load MFA status." });
    }
  });

  app.post("/api/me/mfa/enrol", requireRole(["admin", "director"]), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      const role = auth.role as MfaRole;
      const { table, idColumn } = accountTables[role];
      const row = (await pool.query<{ email: string }>(`SELECT email FROM ${table} WHERE ${idColumn} = $1`, [auth.id])).rows[0];
      return res.json(await enrolMfa(pool, role, auth.id, row?.email || auth.id));
    } catch (error) {
      console.error("MFA ENROL ERROR:", error);
      return res.status(500).json({ message: "Failed to start MFA setup." });
    }
  });

  app.post("/api/me/mfa/confirm", requireRole(["admin", "director"]), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      const code = typeof req.body?.code === "string" ? req.body.code : "";
      return res.json(await confirmMfa(pool, auth.role as MfaRole, auth.id, code));
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 400) return res.status(400).json({ message: (error as Error).message });
      console.error("MFA CONFIRM ERROR:", error);
      return res.status(500).json({ message: "Failed to confirm MFA." });
    }
  });

  // Plan D Task 4: active session list and self-revocation.
  app.get("/api/me/sessions", requireRole(["student", "supervisor", "coordinator", "instructor", "director", "admin"]), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth as AuthedRequest["auth"] & { sid?: string };
      return res.json({ sessions: await listSessions(pool, auth.role, auth.id, auth.sid) });
    } catch (error) {
      console.error("LIST SESSIONS ERROR:", error);
      return res.status(500).json({ message: "Failed to load sessions." });
    }
  });

  app.delete("/api/me/sessions/:id", requireRole(["student", "supervisor", "coordinator", "instructor", "director", "admin"]), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      const revoked = await revokeOwnSession(pool, auth.role, auth.id, String(req.params.id || ""));
      if (!revoked) return res.status(404).json({ message: "Session not found." });
      return res.json({ message: "Session signed out." });
    } catch (error) {
      console.error("REVOKE SESSION ERROR:", error);
      return res.status(500).json({ message: "Failed to sign out session." });
    }
  });

  // Plan D Task 6 (D-21): read-only "view as" for coordinators and the Director (in scope only; admin -> 403).
  app.post("/api/view-as", requireRole(["coordinator", "director"]), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      const { targetKind, targetId, reason } = req.body ?? {};
      if (targetKind !== "student" && targetKind !== "supervisor") {
        return res.status(400).json({ message: "targetKind must be 'student' or 'supervisor'." });
      }
      const imp = await startImpersonation(pool, {
        actorRole: auth.role as "coordinator" | "director",
        actorId: auth.id,
        targetKind: targetKind as ViewAsTargetKind,
        targetId: typeof targetId === "string" ? targetId : "",
        reason: typeof reason === "string" ? reason : "",
        scope: currentScope(),
      });
      const token = jwt.sign(
        {
          role: imp.targetKind,
          id: imp.targetId,
          authVersion: imp.authVersion,
          activeRole: imp.targetKind,
          accountKind: imp.targetKind,
          impersonation_id: imp.id,
          readOnly: true,
          targetName: imp.targetName,
        },
        JWT_SECRET,
        { expiresIn: "15m" }
      );
      return res.json({
        token,
        impersonation: {
          id: imp.id,
          targetKind: imp.targetKind,
          targetId: imp.targetId,
          targetName: imp.targetName,
          expiresAt: imp.expiresAt,
        },
      });
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 400 || status === 404) return res.status(status).json({ message: (error as Error).message });
      console.error("VIEW-AS START ERROR:", error);
      return res.status(500).json({ message: "Failed to start view-as session." });
    }
  });

  app.post("/api/view-as/end", async (req, res) => {
    try {
      const header = req.headers.authorization || "";
      const token = header.startsWith("Bearer ") ? header.slice(7) : null;
      if (!token) return res.status(401).json({ message: "Missing authorization token.", code: SESSION_INVALID });
      let payload: string | jwt.JwtPayload;
      try {
        payload = jwt.verify(token, JWT_SECRET);
      } catch {
        return res.status(401).json({ message: "Invalid or expired token.", code: SESSION_INVALID });
      }
      if (typeof payload === "string") return res.status(401).json({ message: "Invalid token.", code: SESSION_INVALID });
      const impId = typeof payload.impersonation_id === "string" ? payload.impersonation_id : typeof req.body?.id === "string" ? req.body.id : "";
      if (!impId) return res.status(400).json({ message: "impersonation id is required." });
      const active = await activeImpersonation(pool, impId);
      if (!active) return res.status(404).json({ message: "View-as session not found or already ended." });
      await endImpersonation(pool, impId, active.actor_role, active.actor_id);
      return res.json({ message: "View-as session ended." });
    } catch (error) {
      console.error("VIEW-AS END ERROR:", error);
      return res.status(500).json({ message: "Failed to end view-as session." });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | USER MANAGEMENT — STUDENTS (Coordinator only)
  |--------------------------------------------------------------------------
  */

  /*
  | How many students each status chip of the Students page would show
  | (system pass): the same search and filters as the list, one count each,
  | in one query, so the chips can say "Active 21" before they are chosen.
  */
  // scope: studentScope() reads the reader's scope into the filters (readStudentFilters); scope.sql counts their own trainees only (homes.test.cjs).
  app.get(
    "/api/coordinator/students/counts",
    requireCoordinator,
    async (req, res) => {
      try {
        const q = typeof req.query.q === "string" ? `%${req.query.q}%` : "%";
        const scope = studentScope(req.query);
        if ("problem" in scope) return res.status(400).json({ message: scope.problem });
        const bound = scope.bind(
          `
        SELECT
          COUNT(*)::int AS all_students,
          COUNT(*) FILTER (WHERE s.is_active = TRUE)::int AS active,
          COUNT(*) FILTER (WHERE s.is_active = FALSE)::int AS inactive,
          COUNT(*) FILTER (WHERE s.is_active = TRUE AND sup.supervisor_id IS NULL)::int AS unassigned,
          COUNT(*) FILTER (WHERE s.is_active = TRUE AND s.program_id IS NULL)::int AS no_program
        FROM students s
        LEFT JOIN supervisors sup
          ON ${sqlSameId("sup.supervisor_id", "s.supervisor_id")}
        WHERE (s.name ILIKE $1 OR s.email ILIKE $1 OR s.student_id::text ILIKE $1 OR s.company ILIKE $1 OR s.program ILIKE $1)${scope.sql}
        `,
          [q]
        );
        const row = (await pool.query(bound.text, bound.values)).rows[0] ?? {};
        return res.json({
          counts: {
            all: Number(row.all_students) || 0,
            active: Number(row.active) || 0,
            inactive: Number(row.inactive) || 0,
            unassigned: Number(row.unassigned) || 0,
            "no-program": Number(row.no_program) || 0,
          },
        });
      } catch (error) {
        console.error("STUDENT COUNTS ERROR:", error);
        return res.status(500).json({ message: "Failed to count students." });
      }
    }
  );

  // scope: studentScope() reads the reader's scope into the filters (readStudentFilters); scope.sql keeps their own trainees (homes.test.cjs).
  app.get(
    "/api/coordinator/students",
    requireCoordinator,
    async (req, res) => {
      try {
        const q = typeof req.query.q === "string" ? `%${req.query.q}%` : "%";
        const status = req.query.status as string | undefined;
        // Optional: one term's students (its id), or "none" for those with no term.
        // Also optional: college, program, block, company, supervisor.
        const scope = studentScope(req.query);
        if ("problem" in scope) return res.status(400).json({ message: scope.problem });

        // How a paged list is ordered. Without paging the order is by name, as before.
        const order =
          req.query.sort === "progress"
            ? "progress ASC, name ASC, student_id ASC"
            : req.query.sort === "supervisor"
              ? "supervisor_name ASC, name ASC, student_id ASC"
              : "name ASC, student_id ASC";

        const bound = scope.bind(
          `
        SELECT
          s.id, s.student_id, s.email, s.name, s.program, s.company, s.company_id,
          (SELECT d.department_id FROM deployments d WHERE d.student_id = s.student_id AND d.end_date IS NULL) AS department_id,
          (SELECT d.status FROM deployments d WHERE d.student_id = s.student_id AND d.end_date IS NULL) AS deployment_status,
          s.supervisor_id, sup.name AS supervisor_name,
          s.required_hours, s.is_active, s.coordinator_id,
          s.term_id, term.name AS term_name,
          s.program_id, s.major_id, s.block_id,
          prog.short_code AS program_code, prog.college_id,
          major.name AS major_name,
          CASE WHEN blk.id IS NULL THEN NULL
               ELSE blkprog.short_code || ' ' || blk.year_level || UPPER(TRIM(blk.section)) END AS block_name,
          COALESCE((
            SELECT SUM(a.hours) FROM attendance a
            WHERE a.student_id::text = s.student_id::text AND a.status = 'Verified'
          ), 0) AS hours_rendered,
          -- Share of the required hours verified so far, for ordering.
          CASE WHEN COALESCE(s.required_hours, 0) > 0 THEN COALESCE((
            SELECT SUM(a.hours) FROM attendance a
            WHERE a.student_id::text = s.student_id::text AND a.status = 'Verified'
          ), 0) / s.required_hours ELSE 0 END AS progress
        FROM students s
        LEFT JOIN supervisors sup
          ON ${sqlSameId("sup.supervisor_id", "s.supervisor_id")}
        LEFT JOIN terms term ON term.id = s.term_id
        LEFT JOIN programs prog ON prog.id = s.program_id
        LEFT JOIN majors major ON major.id = s.major_id
        LEFT JOIN blocks blk ON blk.id = s.block_id
        LEFT JOIN programs blkprog ON blkprog.id = blk.program_id
        WHERE (s.name ILIKE $1 OR s.email ILIKE $1 OR s.student_id::text ILIKE $1 OR s.company ILIKE $1 OR s.program ILIKE $1)
        AND ($2::text IS NULL
          OR ($2 = 'active' AND s.is_active = TRUE)
          OR ($2 = 'inactive' AND s.is_active = FALSE)
          -- Active students nobody is supervising.
          OR ($2 = 'unassigned' AND s.is_active = TRUE AND sup.supervisor_id IS NULL)
          -- Iteration 20: whose Time Record header lacks its college and formal program name.
          OR ($2 = 'no-program' AND s.is_active = TRUE AND s.program_id IS NULL))${scope.sql}
        -- By name; the student ID settles two of the same name, so the order is the same every time.
        ORDER BY s.name ASC, s.student_id ASC
        `,
          [q, status || null]
        );
        const result = await listQuery(req, { order }, bound.text, bound.values);

        return res.json({ students: result.rows, ...result.page });
      } catch (error) {
        console.error("LIST STUDENTS ERROR:", error);
        return res.status(500).json({
          message: "Failed to list students.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  /**
   * Tells everyone affected when a student is given, moved to, or taken from
   * a supervisor: the student, the new supervisor, and the previous one.
   */
  async function notifySupervisorAssignment(
    studentId: string,
    studentName: string,
    previousSupervisorId: string | null,
    currentSupervisorId: string | null
  ): Promise<void> {
    try {
      if (currentSupervisorId) {
        const supervisor = await pool.query<{ name: string; company: string | null }>(
          `SELECT name, company FROM supervisors WHERE supervisor_id = $1`,
          [currentSupervisorId]
        );
        await createNotification({
          supervisorId: currentSupervisorId,
          title: "New intern assigned",
          message: `${studentName} has been assigned to you by the OJT coordinator.`,
          type: "info",
          entity: { type: "student", id: studentId },
        });
        await createNotification({
          studentId,
          title: "Supervisor assigned",
          message: `${supervisor.rows[0]?.name || "A supervisor"}${
          supervisor.rows[0]?.company ? ` of ${supervisor.rows[0].company}` : ""
        } is now your OJT supervisor.`,
          type: "info",
        });
      }
      if (previousSupervisorId && !sameId(previousSupervisorId, currentSupervisorId)) {
        await createNotification({
          supervisorId: previousSupervisorId,
          title: "Intern reassigned",
          message: `${studentName} is no longer assigned to you.`,
          type: "info",
        });
      }
    } catch (error) {
      // A notification failure must never undo the assignment itself.
      console.error("SUPERVISOR ASSIGNMENT NOTIFICATION ERROR:", error);
    }
  }

  /**
   * Why a student cannot be given this supervisor, or null when they can.
   * A supervisor outside the acting coordinator's scope is refused as one
   * that does not exist (Plan B final review I4). A deactivated supervisor is
   * refused. Either is allowed when they are already the student's supervisor
   * (so an unrelated edit does not fail).
   */
  async function supervisorProblem(
    supervisorId: unknown,
    currentStudentId?: string
  ): Promise<string | null> {
    const id = cleanId(supervisorId);
    if (!id) return null;
    if (currentStudentId) {
      const current = await pool.query(
        `SELECT 1 FROM students WHERE student_id = $1 AND supervisor_id = $2`,
        [currentStudentId, id]
      );
      if (current.rows.length > 0) return null;
    }
    const result = await pool.query<{ is_active: boolean }>(
      `SELECT is_active FROM supervisors WHERE supervisor_id = $1`,
      [id]
    );
    if (result.rows.length === 0 || !(await supervisorInScope(pool, currentScope(), id))) {
      return "Selected supervisor does not exist.";
    }
    if (result.rows[0].is_active) return null;
    return "That supervisor's account is deactivated. Choose an active supervisor.";
  }

  /**
   * Why a coordinator may not place a trainee here, or null: the trainee must
   * land inside their grant (auth/scope.ts placementInScope), checked before
   * anything is written. A program outside is answered as one that does not
   * exist, the words resolvePlacement uses (Plan B final review I4).
   */
  async function placementProblem(
    campusId: number | null | undefined,
    placement: { program_id: number | null; block_id: number | null }
  ): Promise<string | null> {
    if (await placementInScope(pool, currentScope(), { campusId, programId: placement.program_id, blockId: placement.block_id })) return null;
    return placement.program_id === null ? "Choose one of your programs." : "That program does not exist.";
  }

  app.post(
    "/api/coordinator/students",
    requireCoordinator,
    async (req, res) => {
      try {
        const {
          email,
          password,
          name,
          program,
          company,
          required_hours,
        } = req.body;
        // Ids are saved trimmed, so every comparison can be a plain one.
        const student_id = cleanId(req.body?.student_id);
        const supervisor_id = cleanId(req.body?.supervisor_id);

        if (!student_id || !email || !password || !name) {
          return res.status(400).json({
            message: "student_id, email, password, and name are required.",
          });
        }

        const policyError = passwordPolicyError(password);
        if (policyError) {
          return res.status(400).json({ message: `Starting password: ${policyError}` });
        }

        const supervisorIssue = await supervisorProblem(supervisor_id);
        if (supervisorIssue) {
          return res.status(400).json({ message: supervisorIssue });
        }
        const hoursIssue = requiredHoursProblem(required_hours);
        if (hoursIssue) {
          return res.status(400).json({ message: hoursIssue });
        }
        // The pickers send ids; an older form sends only the program as text.
        // The student is on a campus of the acting coordinator's grants (services/campuses.ts).
        const campusId = await campusForCreate(pool, currentScope(), req.body?.campus_id);
        const catalogue = await loadCatalogue(pool, campusId);
        const placement = resolvePlacement(catalogue, {
          program_id: req.body.program_id,
          major_id: req.body.major_id,
          block_id: req.body.block_id,
          program: typeof program === "string" ? program : "",
        });
        if ("problem" in placement) {
          return res.status(400).json({ message: placement.problem });
        }
        const outsideGrant = (await placementProblem(campusId, placement)) ?? (await typedCompanyProblem(pool, currentScope(), company));
        if (outsideGrant) return res.status(400).json({ message: outsideGrant });

        const hashed = await hashPassword(password);

        // The coordinator chose this password, so the student must replace it.
        // Plan B Task 8: the placement is a deployment (services/placementService.ts):
        // only at an approved company with a free slot, as in Phase 1.3.
        const actor = { id: String((req as AuthedRequest).auth?.id ?? "") };
        const created = await inTransaction(pool, async (db) => {
          await db.query(
            `
          INSERT INTO students
            (student_id, email, password, name, program, required_hours, is_active, coordinator_id, must_change_password,
             program_id, major_id, block_id, campus_id)
          VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7, TRUE, $8, $9, $10, $11)
          `,
            [
              student_id,
              email,
              hashed,
              name,
              placement.program_text,
              // Given hours win, then the program's (migration 077), then 180.
              requiredHoursFor(catalogue, required_hours, placement.program_id),
              (req as AuthedRequest).auth?.id || null,
              placement.program_id,
              placement.major_id,
              placement.block_id,
              campusId,
            ]
          );
          await applyPlacement(db, {
            studentId: student_id,
            company: typeof company === "string" ? company : null,
            supervisorId: supervisor_id || null,
            visibleTo: currentScope(),
            actor,
          });
          return (
            await db.query(
              `SELECT id, student_id, email, name, program, company, supervisor_id, required_hours, is_active,
                    program_id, major_id, block_id
             FROM students WHERE student_id = $1`,
              [student_id]
            )
          ).rows[0];
        });

        await createNotification({
          studentId: String(student_id),
          title: "Welcome to INTERNet",
          message: `Your OJT account has been created. You can now log in as ${email}.`,
          type: "info",
        });

        if (supervisor_id) {
          await notifySupervisorAssignment(String(student_id), name, null, String(supervisor_id));
        }

        return res.status(201).json({
          message: "Student account created.",
          student: created,
        });
      } catch (error: any) {
        if (error instanceof PlacementError) return res.status(error.status).json({ code: error.code, message: error.message });
        // A campus the request may not use (campusForCreate): the global handler answers it.
        if (error?.expose === true) throw error;
        console.error("CREATE STUDENT ERROR:", error);

        if (error?.code === "23505") {
          return res.status(409).json({
            message: "A student with that ID or email already exists.",
          });
        }

        return res.status(500).json({
          message: "Failed to create student.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  app.put(
    "/api/coordinator/students/:studentId",
    requireCoordinator,
    async (req, res) => {
      try {
        const { studentId } = req.params;

        const {
          name,
          email,
          program,
          company,
          supervisor_id,
          required_hours,
        } = req.body;

        const supervisorIssue = await supervisorProblem(supervisor_id, String(studentId));
        if (supervisorIssue) {
          return res.status(400).json({ message: supervisorIssue });
        }
        const hoursIssue = requiredHoursProblem(required_hours);
        if (hoursIssue) {
          return res.status(400).json({ message: hoursIssue });
        }

        const before = await pool.query<{ supervisor_id: string | null; required_hours: number }>(
          `SELECT supervisor_id, required_hours FROM students WHERE student_id = $1`,
          [studentId]
        );

        // A field named in the request is saved as sent, so an optional field
        // can be cleared; a field left out of the request keeps its value.
        const sent = (field: string) =>
          Object.prototype.hasOwnProperty.call(req.body ?? {}, field);

        // The pickers: when any of the three ids is sent, the student's place
        // is worked out again from them (and from the program text, for an
        // older row with no program chosen). An edit that sends none of them
        // leaves the program, major and block links as they are.
        const placing = sent("program_id") || sent("major_id") || sent("block_id");
        // Looked up in the student's own campus.
        const studentCampus = placing
          ? (await pool.query<{ campus_id: number }>(`SELECT campus_id FROM students WHERE student_id = $1`, [String(studentId)])).rows[0]?.campus_id
          : undefined;
        const placement = placing
          ? resolvePlacement(await loadCatalogue(pool, studentCampus), {
              program_id: req.body.program_id,
              major_id: req.body.major_id,
              block_id: req.body.block_id,
              program: typeof program === "string" ? program : "",
            })
          : null;
        if (placement && "problem" in placement) {
          return res.status(400).json({ message: placement.problem });
        }
        if (placement) {
          const outsideGrant = await placementProblem(studentCampus, placement);
          if (outsideGrant) return res.status(400).json({ message: outsideGrant });
        }
        if (sent("company")) {
          const companyIssue = await typedCompanyProblem(pool, currentScope(), company);
          if (companyIssue) return res.status(400).json({ message: companyIssue });
        }

        // Plan B Task 8: the department where the trainee is placed (PR-042), one of the company's.
        const departmentSent = sent("department_id");
        const departmentRaw = req.body?.department_id;
        if (departmentSent && departmentRaw !== null && departmentRaw !== "" && !/^\d{1,9}$/.test(String(departmentRaw))) {
          return res.status(400).json({ message: "Choose a department from the list." });
        }
        const departmentId = !departmentSent ? undefined : departmentRaw === null || departmentRaw === "" ? null : Number(departmentRaw);

        // The placement (company, supervisor, department) is the deployment's
        // (services/placementService.ts); everything else is written here.
        const actor = { id: String((req as AuthedRequest).auth?.id ?? "") };
        const updated = await inTransaction(pool, async (db) => {
          const saved = await db.query(
            `
          UPDATE students SET
            name = COALESCE($1, name),
            email = COALESCE($2, email),
            program = CASE WHEN $5::boolean THEN $3::text ELSE program END,
            required_hours = COALESCE($4, required_hours),
            program_id = CASE WHEN $7::boolean THEN $8::int ELSE program_id END,
            major_id = CASE WHEN $7::boolean THEN $9::int ELSE major_id END,
            block_id = CASE WHEN $7::boolean THEN $10::int ELSE block_id END
          WHERE student_id = $6
          RETURNING student_id
          `,
            [
              name || null,
              email || null,
              // A chosen program's name is the text that is displayed.
              placement ? placement.program_text : program || null,
              wholeHours(required_hours),
              sent("program") || placing,
              studentId,
              placing,
              placement?.program_id ?? null,
              placement?.major_id ?? null,
              placement?.block_id ?? null,
            ]
          );
          if (saved.rows.length === 0) return null;
          await applyPlacement(db, {
            studentId: String(studentId),
            // A field left out of the request keeps its value.
            company: sent("company") ? (typeof company === "string" ? company : null) : undefined,
            // Only reassign (or unassign) when the request names a supervisor field.
            supervisorId: sent("supervisor_id") ? cleanId(supervisor_id) || null : undefined,
            departmentId,
            visibleTo: currentScope(),
            actor,
          });
          return (
            await db.query(
              `SELECT id, student_id, email, name, program, company, supervisor_id, required_hours, is_active,
                    program_id, major_id, block_id
             FROM students WHERE student_id = $1`,
              [studentId]
            )
          ).rows[0];
        });

        if (!updated) {
          return res.status(404).json({ message: "Student not found." });
        }

        const previousHours = Number(before.rows[0]?.required_hours);
        const currentHours = Number(updated.required_hours);
        if (previousHours !== currentHours) {
          await createNotification({
            studentId: String(updated.student_id),
            title: "Required hours changed",
            message: `Your required OJT hours were changed from ${previousHours} to ${currentHours} by the OJT coordinator.`,
            type: "info",
          }).catch((error) => console.error("REQUIRED HOURS NOTIFICATION ERROR:", error));
        }

        const previousSupervisor = before.rows[0]?.supervisor_id ?? null;
        const currentSupervisor = updated.supervisor_id ?? null;
        if (cleanId(previousSupervisor) !== cleanId(currentSupervisor)) {
          await notifySupervisorAssignment(
            String(updated.student_id),
            updated.name,
            previousSupervisor,
            currentSupervisor
          );
        }

        // Changing the requirement can complete, or un-complete, the student.
        await syncCompletion(String(updated.student_id));

        return res.json({
          message: "Student updated.",
          student: updated,
        });
      } catch (error) {
        if (error instanceof PlacementError) return res.status(error.status).json({ code: error.code, message: error.message });
        if ((error as { code?: string }).code === "23505") {
          return res.status(409).json({
            message: "That email address is already used by another student.",
          });
        }
        console.error("UPDATE STUDENT ERROR:", error);
        return res.status(500).json({
          message: "Failed to update student.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  app.patch(
    "/api/coordinator/students/:studentId/status",
    requireCoordinator,
    async (req, res) => {
      try {
        const { studentId } = req.params;
        const { is_active } = req.body;

        const result = await pool.query(
          `
        UPDATE students SET is_active = $1
        WHERE student_id = $2
        RETURNING student_id, name, is_active, supervisor_id
        `,
          [Boolean(is_active), studentId]
        );

        if (result.rows.length === 0) {
          return res.status(404).json({ message: "Student not found." });
        }
        if (!is_active) await cutOffAccount("student", String(result.rows[0].student_id));

        if (result.rows[0].supervisor_id) {
          await createNotification({
            supervisorId: String(result.rows[0].supervisor_id),
            title: is_active ? "Intern account reactivated" : "Intern account deactivated",
            message: is_active
              ? `${result.rows[0].name}'s account is active again. Their records are back in your lists.`
              : `${result.rows[0].name}'s account was deactivated by the OJT coordinator. Their records no longer appear in your lists.`,
            type: "info",
          }).catch((error) => console.error("STUDENT STATUS NOTIFICATION ERROR:", error));
        }
        if (is_active) {
          await createNotification({
            studentId: String(result.rows[0].student_id),
            title: "Account reactivated",
            message: "Your OJT account is active again. Your records were kept while it was off.",
            type: "info",
          }).catch((error) => console.error("STUDENT STATUS NOTIFICATION ERROR:", error));
        }

        return res.json({
          message: `Student ${is_active ? "activated" : "deactivated"}.`,
          student: result.rows[0],
        });
      } catch (error) {
        console.error("TOGGLE STUDENT STATUS ERROR:", error);
        return res.status(500).json({
          message: "Failed to update student status.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | USER MANAGEMENT — SUPERVISORS (Coordinator only)
  |--------------------------------------------------------------------------
  */

  app.get(
    "/api/coordinator/supervisors",
    requireCoordinator,
    async (req, res) => {
      try {
        const q = typeof req.query.q === "string" ? `%${req.query.q}%` : "%";
        // Plan B Task 4: only the supervisors inside the coordinator's scope
        // (auth/scope.ts supervisorScopeSql), counting only their interns in it.
        const scope = currentScope();
        const supervisorsInScope = supervisorScopeSql(scope, "sup", 1);
        const internsInScope = traineeScopeSql(scope, "s", 1 + supervisorsInScope.values.length);

        const result = await listQuery(req, { order: "name ASC, supervisor_id ASC" },
          `
        SELECT
          sup.id, sup.supervisor_id, sup.email, sup.name, sup.company,
          supervisor_department_name(sup) AS department, sup.is_active,
          (SELECT COUNT(*) FROM students s
            WHERE ${sqlSameId("s.supervisor_id", "sup.supervisor_id")}
              AND s.is_active = TRUE AND ${internsInScope.sql}
          ) AS intern_count
        FROM supervisors sup
        WHERE (sup.name ILIKE $1 OR sup.email ILIKE $1 OR sup.company ILIKE $1 OR supervisor_department_name(sup) ILIKE $1)
          AND ${supervisorsInScope.sql}
        ORDER BY sup.name ASC
        `,
          [q, ...supervisorsInScope.values, ...internsInScope.values]
        );

        return res.json({ supervisors: result.rows, ...result.page });
      } catch (error) {
        console.error("LIST SUPERVISORS ERROR:", error);
        return res.status(500).json({
          message: "Failed to list supervisors.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  app.get(
    "/api/coordinator/search",
    requireCoordinator,
    async (req, res) => {
      const query = typeof req.query.q === "string" ? req.query.q.trim() : "";

      if (query.length > 100) {
        return res.status(400).json({
          message: "Search query must be 100 characters or fewer.",
        });
      }

      if (query.length < 2) {
        return res.json({ results: [] });
      }

      try {
        const pattern = `%${query}%`;
        // Phase 1.6: a scoped coordinator finds only their students and their concerns.
        const studentsInScope = scopeCondition("student_id", 1);
        const concernsInScope = concernScopeCondition("c", 1);
        const supervisorsInScope = supervisorScopeSql(currentScope(), "sup", 1);
        const [students, supervisors, complaints] = await Promise.all([
          pool.query(
            `SELECT student_id, name, company, program
           FROM students
           WHERE (name ILIKE $1
             OR email ILIKE $1
             OR student_id::text ILIKE $1
             OR company ILIKE $1
             OR program ILIKE $1)${studentsInScope.sql}
           ORDER BY name ASC
           LIMIT 5`,
            [pattern, ...studentsInScope.values]
          ),
          pool.query(
            `SELECT supervisor_id, name, company, supervisor_department_name(sup) AS department
           FROM supervisors sup
           WHERE (name ILIKE $1
             OR email ILIKE $1
             OR supervisor_id::text ILIKE $1
             OR company ILIKE $1
             OR supervisor_department_name(sup) ILIKE $1)
             AND ${supervisorsInScope.sql}
           ORDER BY name ASC
           LIMIT 5`,
            [pattern, ...supervisorsInScope.values]
          ),
          pool.query(
            `SELECT id, category, description, reported_student_name,
                  company_name, status, created_at
           FROM complaints c
           WHERE (category ILIKE $1
             OR description ILIKE $1
             OR student_id::text ILIKE $1
             OR reported_student_name ILIKE $1
             OR company_name ILIKE $1
             OR supervisor_name ILIKE $1
             OR created_at::text ILIKE $1)
             ${concernsInScope.sql}
           ORDER BY created_at DESC
           LIMIT 5`,
            [pattern, ...concernsInScope.values]
          ),
        ]);
        const destination = `?q=${encodeURIComponent(query)}`;
        const results = [
          ...students.rows.map((row) => ({
            type: "student",
            id: String(row.student_id),
            title: row.name,
            detail: `${row.student_id} · ${row.company || row.program || "Student"}`,
            href: `/coordinator/students${destination}`,
          })),
          ...supervisors.rows.map((row) => ({
            type: "supervisor",
            id: String(row.supervisor_id),
            title: row.name,
            detail: `${row.company || row.department || "Supervisor"} · ${row.supervisor_id}`,
            href: `/coordinator/supervisors${destination}`,
          })),
          ...complaints.rows.map((row) => ({
            type: "complaint",
            id: String(row.id),
            title: row.category || "Concern",
            detail: `${row.status} · ${row.reported_student_name || row.company_name || row.description}`,
            href: `/coordinator/complaints${destination}`,
          })),
        ];

        return res.json({ results });
      } catch (error) {
        console.error("COORDINATOR SEARCH ERROR:", error);
        return res.status(500).json({
          message: "Failed to search coordinator records.",
        });
      }
    }
  );

  app.post(
    "/api/coordinator/supervisors",
    requireCoordinator,
    async (req, res) => {
      try {
        const { email, password, name, company, department } = req.body;
        const supervisor_id = cleanId(req.body?.supervisor_id);

        if (!supervisor_id || !email || !password || !name) {
          return res.status(400).json({
            message:
              "supervisor_id, email, password, and name are required.",
          });
        }

        const policyError = passwordPolicyError(password);
        if (policyError) {
          return res.status(400).json({ message: `Starting password: ${policyError}` });
        }

        const hashed = await hashPassword(password);

        // Plan B Task 7: the department is one of the supervisor's own company's
        // (a name from an old client is matched, else "Unassigned"); never made here.
        const newCompanyId = await companyIdByName(pool, company);
        const departmentId = await placeSupervisor(pool, newCompanyId, { id: req.body?.department_id, name: department });
        // No such company yet: the typed text is kept until it exists.
        const held = holdingText(newCompanyId, department);

        // The coordinator chose this password, so the supervisor must replace it.
        const result = await pool.query(
          `
        INSERT INTO supervisors
          (supervisor_id, email, password, name, company, department_id, legacy_department, is_active, must_change_password)
        VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, TRUE)
        RETURNING id, supervisor_id, email, name, company, supervisor_department_name(supervisors) AS department, department_id, is_active
        `,
          [
            supervisor_id,
            email,
            hashed,
            name,
            company || null,
            departmentId,
            held,
          ]
        );

        return res.status(201).json({
          message: "Supervisor account created.",
          supervisor: result.rows[0],
        });
      } catch (error: any) {
        if (error instanceof DepartmentError) return res.status(error.status).json({ message: error.reply });
        console.error("CREATE SUPERVISOR ERROR:", error);

        if (error?.code === "23505") {
          return res.status(409).json({
            message: "A supervisor with that ID or email already exists.",
          });
        }

        return res.status(500).json({
          message: "Failed to create supervisor.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  app.put(
    "/api/coordinator/supervisors/:supervisorId",
    requireCoordinator,
    async (req, res) => {
      try {
        const { supervisorId } = req.params;
        const { name, email, company, department } = req.body;
        // A field named in the request is saved as sent, so it can be cleared.
        const sent = (field: string) =>
          Object.prototype.hasOwnProperty.call(req.body ?? {}, field);

        // Plan B Task 7: a department is one of the supervisor's own company's.
        // The company is the one named now, or the one they have; a name from an
        // old client is matched (case aside), else "Unassigned".
        const placing = sent("department") || sent("department_id");
        let departmentId: number | null = null;
        let held: string | null = null;
        let holding = false;
        if (placing) {
          const current = (await pool.query<{ company_id: number | null; department_id: number | null }>(`SELECT company_id, department_id FROM supervisors WHERE supervisor_id = $1`, [supervisorId])).rows[0];
          const companyId = sent("company") ? await companyIdByName(pool, company) : current?.company_id ?? null;
          departmentId = await placeSupervisor(pool, companyId, { id: req.body?.department_id, name: department, currentId: current?.department_id ?? null });
          // No company on file: the typed text is kept as holding text.
          holding = companyId === null;
          held = holdingText(companyId, department);
        }

        const result = await pool.query(
          `
        UPDATE supervisors SET
          name = COALESCE($1, name),
          email = COALESCE($2, email),
          company = CASE WHEN $6::boolean THEN $3::text ELSE company END,
          department_id = CASE WHEN $7::boolean THEN $4::int ELSE department_id END,
          legacy_department = CASE WHEN $9::boolean THEN $8::text ELSE legacy_department END
        WHERE supervisor_id = $5
        RETURNING id, supervisor_id, email, name, company, supervisor_department_name(supervisors) AS department, department_id, is_active
        `,
          [
            name || null,
            email || null,
            company || null,
            departmentId,
            supervisorId,
            sent("company"),
            placing,
            held,
            holding,
          ]
        );

        if (result.rows.length === 0) {
          return res.status(404).json({ message: "Supervisor not found." });
        }

        return res.json({
          message: "Supervisor updated.",
          supervisor: result.rows[0],
        });
      } catch (error) {
        if ((error as { code?: string }).code === "23505") {
          return res.status(409).json({
            message: "That email address is already used by another supervisor.",
          });
        }
        if (error instanceof DepartmentError) return res.status(error.status).json({ message: error.reply });
        console.error("UPDATE SUPERVISOR ERROR:", error);
        return res.status(500).json({
          message: "Failed to update supervisor.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  app.patch(
    "/api/coordinator/supervisors/:supervisorId/status",
    requireCoordinator,
    async (req, res) => {
      try {
        const { supervisorId } = req.params;
        const { is_active } = req.body;

        if (!is_active) {
          const assigned = await pool.query<{ count: string }>(
            `SELECT COUNT(*) AS count FROM students
           WHERE supervisor_id = $1 AND is_active = TRUE`,
            [supervisorId]
          );
          const interns = Number(assigned.rows[0]?.count || 0);
          if (interns > 0) {
            return res.status(409).json({
              message: `This supervisor still has ${interns} active ${
              interns === 1 ? "intern" : "interns"
            }. Assign ${interns === 1 ? "that intern" : "them"} to another supervisor first, so their work is not left without a reviewer.`,
            });
          }
        }

        const result = await pool.query(
          `
        UPDATE supervisors SET is_active = $1
        WHERE supervisor_id = $2
        RETURNING supervisor_id, name, is_active
        `,
          [Boolean(is_active), supervisorId]
        );

        if (result.rows.length === 0) {
          return res.status(404).json({ message: "Supervisor not found." });
        }
        if (!is_active) await cutOffAccount("supervisor", String(result.rows[0].supervisor_id));

        return res.json({
          message: `Supervisor ${is_active ? "activated" : "deactivated"}.`,
          supervisor: result.rows[0],
        });
      } catch (error) {
        console.error("TOGGLE SUPERVISOR STATUS ERROR:", error);
        return res.status(500).json({
          message: "Failed to update supervisor status.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );
}
