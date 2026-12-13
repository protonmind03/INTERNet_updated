/*
| The database test, and the student and supervisor sign-ins.
|
| G-4: cut out of server.ts unchanged. server.ts calls registerLoginRoutes at
| the same point in its route order as before.
*/
import type { Express } from "express";
import type { ServerDeps } from "../server";
import { isOtpForced } from "../ops/otp";
import { PH_TIME_ZONE } from "../services/phTime";

export function registerLoginRoutes(app: Express, deps: Pick<ServerDeps, "ENFORCE_PASSWORD_CHANGE" | "loginGuard" | "pool" | "signToken" | "strengthenPasswordHash" | "verifyPassword">): void {
  const { ENFORCE_PASSWORD_CHANGE, loginGuard, pool, signToken, strengthenPasswordHash, verifyPassword } = deps;

  /*
  |--------------------------------------------------------------------------
  | DATABASE TEST
  |--------------------------------------------------------------------------
  */

  app.get("/api/test-db", async (_req, res) => {
    // Diagnostic endpoint: unavailable in production so it cannot be used to
    // probe the database from the public internet.
    if (process.env.NODE_ENV === "production") {
      return res.status(404).json({ message: "Not found." });
    }
    try {
      const result = await pool.query(
        "SELECT NOW() AS now"
      );

      return res.json({
        message: "Database connected!",
        timezone: PH_TIME_ZONE,
        time: result.rows[0].now,
      });
    } catch (error) {
      console.error(
        "DATABASE ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Database connection failed.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | STUDENT LOGIN
  |--------------------------------------------------------------------------
  */

  // scope: pre-auth sign-in; reads the one student the login id names, and returns only that account (checked Plan B Task 10).
  app.post(
    "/api/login/student",
    loginGuard("student"),
    async (req, res) => {
      try {
        const {
          email,
          password,
        } = req.body;

        if (!email || !password) {
          return res.status(400).json({
            message:
              "Email and password are required.",
          });
        }

        const result =
          await pool.query(
            `
          SELECT
            id,
            student_id,
            email,
            password,
            name,
            program,
            company,
            supervisor_id,
            required_hours,
            is_active,
            auth_version,
            must_change_password
          FROM students
          WHERE LOWER(email) = LOWER(TRIM($1))
          OR student_id::text = TRIM($1)
          `,
            [
              email,
            ]
          );

        if (result.rows.length === 0) {
          return res.status(401).json({
            message:
              "Invalid student email or password.",
          });
        }

        const student =
          result.rows[0];

        const passwordOk = await verifyPassword(
          password,
          student.password
        );

        if (!passwordOk) {
          return res.status(401).json({
            message:
              "Invalid student email or password.",
          });
        }

        if (student.is_active === false) {
          return res.status(403).json({
            message:
              "This account has been deactivated. Please contact your OJT coordinator.",
          });
        }

        await strengthenPasswordHash(
          "student",
          String(student.student_id),
          password,
          student.password
        );
        delete student.password;
        student.must_change_password =
          (ENFORCE_PASSWORD_CHANGE || isOtpForced("student", String(student.student_id))) &&
          student.must_change_password === true;

        return res.json({
          message:
            "Login successful!",
          student,
          must_change_password: student.must_change_password,
          token: signToken(
            "student",
            String(student.student_id),
            Number(student.auth_version)
          ),
        });
      } catch (error) {
        console.error(
          "STUDENT LOGIN ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Login failed.",
          error:
            error instanceof Error
              ? error.message
              : String(error),
        });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | SUPERVISOR LOGIN
  |--------------------------------------------------------------------------
  */

  app.post(
    "/api/login/supervisor",
    loginGuard("supervisor"),
    async (req, res) => {
      try {
        const {
          email,
          password,
        } = req.body;

        if (!email || !password) {
          return res.status(400).json({
            message:
              "Email and password are required.",
          });
        }

        const result =
          await pool.query(
            `
          SELECT
            id,
            supervisor_id,
            email,
            password,
            name,
            company,
            supervisor_department_name(supervisors) AS department,
            is_active,
            auth_version,
            must_change_password
          FROM supervisors
          WHERE LOWER(email) = LOWER(TRIM($1))
          `,
            [
              email,
            ]
          );

        if (result.rows.length === 0) {
          return res.status(401).json({
            message:
              "Invalid supervisor email or password.",
          });
        }

        const supervisor =
          result.rows[0];

        const passwordOk = await verifyPassword(
          password,
          supervisor.password
        );

        if (!passwordOk) {
          return res.status(401).json({
            message:
              "Invalid supervisor email or password.",
          });
        }

        if (supervisor.is_active === false) {
          return res.status(403).json({
            message:
              "This account has been deactivated. Please contact your OJT coordinator.",
          });
        }

        await strengthenPasswordHash(
          "supervisor",
          String(supervisor.supervisor_id),
          password,
          supervisor.password
        );
        delete supervisor.password;
        supervisor.must_change_password =
          (ENFORCE_PASSWORD_CHANGE || isOtpForced("supervisor", String(supervisor.supervisor_id))) &&
          supervisor.must_change_password === true;

        return res.json({
          message:
            "Login successful!",
          supervisor,
          must_change_password: supervisor.must_change_password,
          token: signToken(
            "supervisor",
            String(supervisor.supervisor_id),
            Number(supervisor.auth_version)
          ),
        });
      } catch (error) {
        console.error(
          "SUPERVISOR LOGIN ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Supervisor login failed.",
          error:
            error instanceof Error
              ? error.message
              : String(error),
        });
      }
    }
  );
}
