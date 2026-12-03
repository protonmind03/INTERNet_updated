// Fixture for check-scope. Not compiled or run.
export function register(app: any, pool: any) {
  app.get("/api/clean/scoped", async (req: any, res: any) => {
    const scope = traineeScopeSql(req.scope, "s", 0);
    res.json((await pool.query(`SELECT * FROM students s WHERE ${scope.sql}`, scope.values)).rows);
  });
}
