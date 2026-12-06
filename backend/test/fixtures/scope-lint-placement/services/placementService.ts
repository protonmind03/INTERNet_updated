// Fixture: the one file allowed to write the placement columns.
export async function place(db: any) {
  await db.query(`UPDATE students SET company = $2, supervisor_id = $3 WHERE student_id = $1`, ["a", "b", "c"]);
}
