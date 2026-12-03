// Fixture for check-scope. Not compiled or run.
export function register(app: any, pool: any, requireRole: any, requireCoordinator: any, sameId: any) {
  app.get("/api/coord/list", requireCoordinator, async (req: any, res: any) => {
    const auth = req.auth;
    console.log("audit", auth.id);
    res.json((await pool.query("SELECT * FROM students")).rows);
  });

  // A student-only route that only logs the id does not own its records either.
  app.get("/api/coord/student-log", requireRole(["student"]), async (req: any, res: any) => {
    const auth = req.auth;
    console.log("audit", auth.id);
    res.json((await pool.query("SELECT * FROM students")).rows);
  });

  // A coordinator route that compares auth.id to a student id is still not an own record.
  app.get("/api/coord/compare", requireRole(["coordinator"]), async (req: any, res: any) => {
    const auth = req.auth;
    if (!sameId(auth.id, req.params.studentId)) return res.status(403).end();
    res.json((await pool.query("SELECT * FROM students")).rows);
  });
}
