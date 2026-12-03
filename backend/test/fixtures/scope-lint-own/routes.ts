// Fixture for check-scope. Not compiled or run.
export function register(app: any, pool: any, requireRole: any, sameId: any) {
  app.get("/api/own/:sid/journal", requireRole(["student"]), async (req: any, res: any) => {
    const auth = req.auth;
    if (!sameId(auth.id, req.params.studentId)) return res.status(403).end();
    res.json((await pool.query("SELECT * FROM journals WHERE student_id = $1", [req.params.sid])).rows);
  });

  app.get("/api/own/supervisor", requireRole("supervisor"), async (req: any, res: any) => {
    const auth = req.auth;
    res.json((await pool.query("SELECT * FROM deployments WHERE supervisor_id = $1", [auth.id])).rows);
  });
}
