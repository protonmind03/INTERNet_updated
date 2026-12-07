// The off-site copy of every uploaded template file (Plan A, Task 5; design A §7:
// "backup at upload time, not at purge time").
//
// Task 4 calls backupVersion from the upload pipeline (lifecycle.ts) right after the
// file is stored; Task 5 fills it in (an encrypted copy in R2_TEMPLATE_BACKUP_BUCKET
// plus a manifest entry). Until then it does nothing, and backup_key and
// backup_verified_at stay NULL, so the purge job (Task 5) refuses to delete any file.

export type BackupTarget = { versionId: number; code: string; version: string; sha256: string; sourceKey: string };

/** TASK 5: copy the stored bytes to the template backup bucket. A no-op until then. */
export async function backupVersion(_target: BackupTarget, _bytes: Uint8Array): Promise<void> {
  // Intentionally empty until Task 5.
}
