// Fixture for check-scope. Not compiled or run.
export function register(app: any, pool: any) {
  app.get("/api/fixture/unscoped", async (_req: any, res: any) => {
    const rows = await pool.query("SELECT * FROM students");
    res.json(rows.rows);
  });

  app.get("/api/fixture/scoped", async (req: any, res: any) => {
    const scope = traineeScopeSql(req.scope, "s", 0);
    const rows = await pool.query(`SELECT * FROM students s WHERE ${scope.sql}`, scope.values);
    res.json(rows.rows);
  });

  // scope: public counts, no names
  app.get("/api/fixture/commented", async (_req: any, res: any) => {
    const rows = await pool.query("SELECT count(*) FROM students");
    res.json(rows.rows);
  });
}
