// Fixture for check-scope's placement rule. Not compiled or run.
// Every write below of students.company, company_id or supervisor_id is
// outside services/placementService.ts, so each one fails; the reads and the
// other columns do not.
export function register(app: any, pool: any) {
  // scope: fixture
  app.put("/api/placement/direct", async (req: any, res: any) => {
    await pool.query(`UPDATE students SET company_id = $2 WHERE student_id = $1`, [req.params.id, 1]);
    await pool.query(
      `UPDATE students s
       SET name = $2,
           supervisor_id = $3
       WHERE s.student_id = $1`,
      [req.params.id, "x", "y"]
    );
    await pool.query(`INSERT INTO students (student_id, email, password, name, company) VALUES ($1, $2, $3, $4, $5)`, []);
    await pool.query(`UPDATE students SET is_active = FALSE WHERE company_id = $1 AND supervisor_id = $2`, [1, "y"]);
    for (const table of ["students", "supervisors"]) {
      await pool.query(`UPDATE ${table} SET company_id = $1 WHERE company = $2`, [1, "x"]);
    }
    res.json({ ok: true });
  });
}
