// Fixture: scripts are checked too.
export async function seed(db: any) {
  await db.query(`UPDATE students SET company = 'x' WHERE student_id = 'y'`);
}
