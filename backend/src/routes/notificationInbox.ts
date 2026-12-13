/*
| Reading notifications: the list, the unread count, marking read.
|
| G-4: cut out of server.ts unchanged. server.ts calls registerNotificationInboxRoutes at
| the same point in its route order as before.
*/
import type { Express } from "express";
import type { ServerDeps, AuthedRequest } from "../server";
import { NOTIFICATION_COLUMN } from "../services/accountRoles";
import { sameId } from "../services/ids";

export function registerNotificationInboxRoutes(app: Express, deps: Pick<ServerDeps, "notificationList" | "pool" | "requireRole">): void {
  const { notificationList, pool, requireRole } = deps;

  /*
  |--------------------------------------------------------------------------
  | GET NOTIFICATIONS
  |--------------------------------------------------------------------------
  */

  app.get(
    "/api/notifications/student/:studentId",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const {
          studentId,
        } = req.params;

        if (!auth || !sameId(auth.id, studentId)) {
          return res.status(403).json({
            message: "You can only view your own notifications.",
          });
        }

        if (!studentId) {
          return res.status(400).json({
            message:
              "Student ID is required.",
          });
        }

        return res.json(await notificationList(req, "student_id", auth.id, ""));
      } catch (error) {
        console.error(
          "GET NOTIFICATIONS ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to get notifications.",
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
  | COMPATIBILITY ROUTE FOR OLD NOTIFICATION FRONTEND
  |--------------------------------------------------------------------------
  */

  app.get(
    "/api/notifications/:studentId",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const {
          studentId,
        } = req.params;

        if (!auth || !sameId(auth.id, studentId)) {
          return res.status(403).json({
            message: "You can only view your own notifications.",
          });
        }

        if (!studentId) {
          return res.status(400).json({
            message:
              "Student ID is required.",
          });
        }

        const result =
          await pool.query(
            `
          SELECT
            id,
            student_id,
            title,
            message,
            type,
            is_read,
            created_at,
            link,
            entity_type,
            entity_id
          FROM notifications
          WHERE student_id = $1
          ORDER BY created_at DESC
          `,
            [studentId]
          );

        return res.json({
          notifications:
            result.rows,
        });
      } catch (error) {
        console.error(
          "GET NOTIFICATIONS COMPATIBILITY ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to get notifications.",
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
  | UNREAD NOTIFICATION COUNT
  |--------------------------------------------------------------------------
  */

  app.get(
    "/api/notifications/student/:studentId/unread-count",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const {
          studentId,
        } = req.params;

        if (!auth || !sameId(auth.id, studentId)) {
          return res.status(403).json({
            message: "You can only view your own notification count.",
          });
        }

        if (!studentId) {
          return res.status(400).json({
            message:
              "Student ID is required.",
          });
        }

        const result =
          await pool.query(
            `
          SELECT
            COUNT(*) AS count
          FROM notifications
          WHERE student_id = $1
          AND is_read = FALSE
          `,
            [studentId]
          );

        return res.json({
          count:
            Number(
              result.rows[0].count
            ),
        });
      } catch (error) {
        console.error(
          "GET UNREAD NOTIFICATION COUNT ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to get unread notification count.",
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
  | MARK NOTIFICATION AS READ
  |--------------------------------------------------------------------------
  */

  app.put(
    "/api/notifications/:id/read",
    requireRole(["student", "supervisor", "coordinator", "director", "admin"]),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const {
          id,
        } = req.params;
        if (!auth) {
          return res.status(401).json({ message: "Authentication is required." });
        }
        const recipientColumn = NOTIFICATION_COLUMN[auth.role];

        const result =
          await pool.query(
            `
          UPDATE notifications
          SET is_read = TRUE
          WHERE id = $1
          AND ${recipientColumn} = $2

          RETURNING
            id,
            student_id,
            supervisor_id,
            coordinator_id,
            title,
            message,
            type,
            is_read,
            created_at
          `,
            [id, auth.id]
          );

        if (
          result.rows.length === 0
        ) {
          return res.status(404).json({
            message:
              "Notification not found.",
          });
        }

        return res.json({
          message:
            "Notification marked as read.",

          notification:
            result.rows[0],
        });
      } catch (error) {
        console.error(
          "MARK NOTIFICATION READ ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to mark notification as read.",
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
  | MARK ALL NOTIFICATIONS AS READ
  |--------------------------------------------------------------------------
  */

  app.put(
    "/api/notifications/student/:studentId/read-all",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const {
          studentId,
        } = req.params;

        if (!auth || !sameId(auth.id, studentId)) {
          return res.status(403).json({
            message: "You can only mark your own notifications as read.",
          });
        }

        if (!studentId) {
          return res.status(400).json({
            message:
              "Student ID is required.",
          });
        }

        await pool.query(
          `
        UPDATE notifications
        SET is_read = TRUE
        WHERE student_id = $1
        AND is_read = FALSE
        `,
          [studentId]
        );

        return res.json({
          message:
            "All notifications marked as read.",
        });
      } catch (error) {
        console.error(
          "MARK ALL NOTIFICATIONS READ ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to mark notifications as read.",
          error:
            error instanceof Error
              ? error.message
              : String(error),
        });
      }
    }
  );

  // Marks every notification of the signed-in account as read, for any role.
  app.put(
    "/api/notifications/read-all",
    requireRole(["student", "supervisor", "coordinator", "director", "admin"]),
    async (req, res) => {
      const auth = (req as AuthedRequest).auth;
      if (!auth) {
        return res.status(401).json({ message: "Authentication is required." });
      }
      const recipientColumn = NOTIFICATION_COLUMN[auth.role];

      try {
        const result = await pool.query(
          `UPDATE notifications SET is_read = TRUE
         WHERE ${recipientColumn} = $1 AND is_read = FALSE`,
          [auth.id]
        );
        return res.json({
          message: "All notifications marked as read.",
          updated: result.rowCount ?? 0,
        });
      } catch (error) {
        console.error("MARK ALL NOTIFICATIONS READ ERROR:", error);
        return res.status(500).json({
          message: "Failed to mark notifications as read.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );
}
