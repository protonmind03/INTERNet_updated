import { createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import PizZip from "pizzip";
import type { Pool, PoolClient } from "pg";
import { traineeScopeSql, type Scope } from "../auth/scope";
import { BCRYPT_ROUNDS } from "../services/passwordHash";
import { generateOneTimePassword, markOtpIssued } from "./otp";

/*
|--------------------------------------------------------------------------
| BULK IMPORT WITH DRY RUN, IDEMPOTENCY & UNDO (Plan D Task 8)
|--------------------------------------------------------------------------
|
| Accepts CSV or XLSX (<= 5 MB, <= 5,000 rows) for:
|   students | supervisors | companies | deployments
|
| 1. Dry run validates every row against schema & caller scope and stores
|    the plan in import_batches / import_batch_rows without mutating any
|    target table. Re-submitting the same idempotency_key replays the
|    existing batch.
| 2. Commit runs via the pg-boss job `imports.commit` (atomic transaction),
|    capturing `before` snapshots for updates and inserting/updating rows.
| 3. Undo checks every created entity for dependent records (attendance,
|    documents, deployments with hours, etc.). If any blocking row exists,
|    undo refuses with 409 listing them; otherwise it deletes inserts and
|    restores `before` snapshots for updates.
|
*/

export const MAX_IMPORT_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 5000;

export type ImportKind = "students" | "supervisors" | "companies" | "deployments";
const VALID_KINDS = new Set<ImportKind>(["students", "supervisors", "companies", "deployments"]);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isImportKind(value: unknown): value is ImportKind {
  return typeof value === "string" && VALID_KINDS.has(value as ImportKind);
}

export type ImportErrorItem = {
  row: number;
  field: string;
  message: string;
};

export type BlockingRow = {
  row: number;
  entityKind: string;
  entityId: string;
  reason: string;
};

export type DryRunResult = {
  batchId: string;
  kind: ImportKind;
  status: string;
  rowsTotal: number;
  rowsOk: number;
  rowsFailed: number;
  errors: ImportErrorItem[];
  replayed: boolean;
};

/*
|--------------------------------------------------------------------------
| CSV & XLSX PARSERS
|--------------------------------------------------------------------------
*/

function normalizeHeader(raw: string): string {
  return raw
    .replace(/^\uFEFF/, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

export function parseCsv(text: string): Record<string, string>[] {
  const input = text.replace(/^\uFEFF/, "");
  const matrix: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field.trim());
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) matrix.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell.length > 0)) matrix.push(row);
  }
  return matrixToRecords(matrix);
}

export function parseXlsx(buffer: Buffer): Record<string, string>[] {
  let zip: PizZip;
  try {
    zip = new PizZip(buffer);
  } catch {
    throw new Error("The Excel file could not be opened (invalid .xlsx archive).");
  }

  // Read shared strings if present
  const sharedStrings: string[] = [];
  const ssFile = zip.file("xl/sharedStrings.xml");
  if (ssFile) {
    const ssXml = ssFile.asText();
    const siMatches = ssXml.match(/<si\b[^>]*>[\s\S]*?<\/si>/g) ?? [];
    for (const si of siMatches) {
      const parts = [...si.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => decodeXmlEntities(m[1]));
      sharedStrings.push(parts.join(""));
    }
  }

  // Locate first worksheet
  const sheetPath =
    zip.file("xl/worksheets/sheet1.xml")?.name ??
    Object.keys(zip.files)
      .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
      .sort()[0];
  if (!sheetPath) {
    throw new Error("The Excel file has no worksheet.");
  }
  const sheetXml = zip.file(sheetPath)!.asText();
  const matrix: string[][] = [];
  const rowMatches = sheetXml.match(/<row\b[^>]*>[\s\S]*?<\/row>/g) ?? [];
  for (const rowXml of rowMatches) {
    const cells: string[] = [];
    const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
    let m: RegExpExecArray | null;
    while ((m = cellRegex.exec(rowXml)) !== null) {
      const attrs = m[1];
      const inner = m[2];
      const refMatch = attrs.match(/\br="([A-Z]+)\d+"/);
      const colIdx = refMatch ? colLettersToIndex(refMatch[1]) : cells.length;
      const typeMatch = attrs.match(/\bt="([^"]+)"/);
      const cellType = typeMatch ? typeMatch[1] : "";

      let value = "";
      if (cellType === "inlineStr") {
        const parts = [...inner.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((t) => decodeXmlEntities(t[1]));
        value = parts.join("");
      } else {
        const vMatch = inner.match(/<v>([\s\S]*?)<\/v>/);
        if (vMatch) {
          const raw = decodeXmlEntities(vMatch[1]);
          if (cellType === "s") {
            value = sharedStrings[Number(raw)] ?? "";
          } else {
            value = raw;
          }
        }
      }
      while (cells.length < colIdx) cells.push("");
      cells[colIdx] = value.trim();
    }
    if (cells.some((c) => c.length > 0)) matrix.push(cells);
  }
  return matrixToRecords(matrix);
}

function matrixToRecords(matrix: string[][]): Record<string, string>[] {
  if (matrix.length < 2) return [];
  const headers = matrix[0].map(normalizeHeader);
  const out: Record<string, string>[] = [];
  for (let i = 1; i < matrix.length; i++) {
    const row = matrix[i];
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const key = headers[c];
      if (!key) continue;
      obj[key] = (row[c] ?? "").trim();
    }
    out.push(obj);
  }
  return out;
}

export function parseImportFile(buffer: Buffer, filename: string): Record<string, string>[] {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".xlsx")) return parseXlsx(buffer);
  if (lower.endsWith(".csv")) return parseCsv(buffer.toString("utf8"));
  // Magic byte fallback (PK\x03\x04 = zip/xlsx)
  if (buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04) {
    return parseXlsx(buffer);
  }
  return parseCsv(buffer.toString("utf8"));
}

/*
|--------------------------------------------------------------------------
| DRY RUN
|--------------------------------------------------------------------------
*/

export async function createImportDryRun(
  pool: Pool,
  input: {
    kind: ImportKind;
    fileName: string;
    buffer: Buffer;
    idempotencyKey: string;
    actor: { role: string; id: string };
    scope: Scope;
  }
): Promise<DryRunResult> {
  // Idempotency replay check first.
  const existing = await pool.query<{
    id: string;
    kind: ImportKind;
    status: string;
    rows_total: number;
    rows_ok: number;
    rows_failed: number;
  }>(
    `SELECT id, kind, status, rows_total, rows_ok, rows_failed
     FROM import_batches
     WHERE idempotency_key = $1`,
    [input.idempotencyKey]
  );
  if (existing.rows.length > 0) {
    const b = existing.rows[0];
    const errs = await pool.query<{ row_no: number; error_field: string | null; error: string }>(
      `SELECT row_no, error_field, error
       FROM import_batch_rows
       WHERE batch_id = $1 AND action = 'error'
       ORDER BY row_no ASC`,
      [b.id]
    );
    return {
      batchId: b.id,
      kind: b.kind,
      status: b.status,
      rowsTotal: b.rows_total,
      rowsOk: b.rows_ok,
      rowsFailed: b.rows_failed,
      errors: errs.rows.map((e) => ({ row: e.row_no, field: e.error_field || "", message: e.error })),
      replayed: true,
    };
  }

  const rows = parseImportFile(input.buffer, input.fileName);
  if (rows.length === 0) {
    throw Object.assign(new Error("The file has no data rows to import."), { status: 400 });
  }
  if (rows.length > MAX_IMPORT_ROWS) {
    throw Object.assign(new Error(`Import at most ${MAX_IMPORT_ROWS.toLocaleString()} rows at a time.`), { status: 400 });
  }

  const fileSha256 = createHash("sha256").update(input.buffer).digest("hex");

  // Load reference lookups for fast validation
  const campuses = await pool.query<{ id: number; code: string; name: string }>(`SELECT id, code, name FROM campuses`);
  const campusByCode = new Map<string, number>();
  for (const c of campuses.rows) {
    campusByCode.set(c.code.toUpperCase(), c.id);
    campusByCode.set(String(c.id), c.id);
    campusByCode.set(c.name.toLowerCase(), c.id);
  }
  const defaultCampusId =
    input.scope.kind === "grants" && input.scope.campuses.length > 0
      ? input.scope.campuses[0]
      : campusByCode.get("LN") ?? campuses.rows[0]?.id ?? null;

  const allowedCampusSet =
    input.actor.role === "admin" || (input.scope.kind === "grants" && input.scope.system)
      ? null
      : input.scope.kind === "grants"
        ? new Set(input.scope.campuses)
        : new Set<number>();

  type PlannedRow = {
    rowNo: number;
    entityKind: string;
    entityId: string | null;
    action: "insert" | "update" | "error";
    payload: Record<string, unknown>;
    errorField?: string;
    error?: string;
  };

  const planned: PlannedRow[] = [];
  const errors: ImportErrorItem[] = [];

  if (input.kind === "students") {
    const existingStudents = new Set(
      (await pool.query<{ student_id: string }>(`SELECT student_id FROM students`)).rows.map((r) => r.student_id)
    );
    const seenIds = new Set<string>();
    const seenEmails = new Set<string>();

    for (let i = 0; i < rows.length; i++) {
      const rowNo = i + 2; // 1-indexed including header row
      const r = rows[i];
      const studentId = (r.student_id || "").trim();
      const name = (r.name || "").trim();
      const email = (r.email || "").trim().toLowerCase();
      const campusRaw = (r.campus_code || r.campus_id || r.campus || "").trim();
      const campusId = campusRaw
        ? campusByCode.get(campusRaw.toUpperCase()) ?? campusByCode.get(campusRaw.toLowerCase()) ?? null
        : defaultCampusId;
      const reqHoursRaw = (r.required_hours || "").trim();
      const requiredHours = reqHoursRaw ? Number(reqHoursRaw) : 180;

      const fail = (field: string, message: string) => {
        errors.push({ row: rowNo, field, message });
        planned.push({ rowNo, entityKind: "student", entityId: studentId || null, action: "error", payload: {}, errorField: field, error: message });
      };

      if (!studentId || studentId.length > 50) { fail("student_id", "Student ID is required (max 50 chars)."); continue; }
      if (!name) { fail("name", "Name is required."); continue; }
      if (!email || !EMAIL_RE.test(email)) { fail("email", "Valid email is required."); continue; }
      if (!Number.isInteger(requiredHours) || requiredHours < 0 || requiredHours > 5000) {
        fail("required_hours", "Required hours must be an integer between 0 and 5,000.");
        continue;
      }
      if (!campusId) { fail("campus_code", "Campus could not be resolved."); continue; }
      if (allowedCampusSet !== null && !allowedCampusSet.has(campusId)) {
        fail("campus_code", "Campus is outside your scope.");
        continue;
      }
      if (seenIds.has(studentId.toLowerCase())) { fail("student_id", "Duplicate student_id in file."); continue; }
      if (seenEmails.has(email)) { fail("email", "Duplicate email in file."); continue; }
      seenIds.add(studentId.toLowerCase());
      seenEmails.add(email);

      const action = existingStudents.has(studentId) ? "update" : "insert";
      planned.push({
        rowNo,
        entityKind: "student",
        entityId: studentId,
        action,
        payload: { student_id: studentId, name, email, campus_id: campusId, required_hours: requiredHours },
      });
    }
  } else if (input.kind === "supervisors") {
    const existingSups = new Set(
      (await pool.query<{ supervisor_id: string }>(`SELECT supervisor_id FROM supervisors`)).rows.map((r) => r.supervisor_id)
    );
    const seenIds = new Set<string>();
    const seenEmails = new Set<string>();

    for (let i = 0; i < rows.length; i++) {
      const rowNo = i + 2;
      const r = rows[i];
      const supervisorId = (r.supervisor_id || "").trim();
      const name = (r.name || "").trim();
      const email = (r.email || "").trim().toLowerCase();
      const company = (r.company || "").trim() || null;
      const position = (r.position || "").trim() || null;

      const fail = (field: string, message: string) => {
        errors.push({ row: rowNo, field, message });
        planned.push({ rowNo, entityKind: "supervisor", entityId: supervisorId || null, action: "error", payload: {}, errorField: field, error: message });
      };

      if (!supervisorId || supervisorId.length > 50) { fail("supervisor_id", "Supervisor ID is required (max 50 chars)."); continue; }
      if (!name) { fail("name", "Name is required."); continue; }
      if (!email || !EMAIL_RE.test(email)) { fail("email", "Valid email is required."); continue; }
      if (seenIds.has(supervisorId.toLowerCase())) { fail("supervisor_id", "Duplicate supervisor_id in file."); continue; }
      if (seenEmails.has(email)) { fail("email", "Duplicate email in file."); continue; }
      seenIds.add(supervisorId.toLowerCase());
      seenEmails.add(email);

      const action = existingSups.has(supervisorId) ? "update" : "insert";
      planned.push({
        rowNo,
        entityKind: "supervisor",
        entityId: supervisorId,
        action,
        payload: { supervisor_id: supervisorId, name, email, company, position },
      });
    }
  } else if (input.kind === "companies") {
    const existingCos = new Map<string, number>();
    for (const c of (await pool.query<{ id: number; name: string }>(`SELECT id, name FROM companies`)).rows) {
      existingCos.set(c.name.trim().toLowerCase(), c.id);
    }
    const seenNames = new Set<string>();

    for (let i = 0; i < rows.length; i++) {
      const rowNo = i + 2;
      const r = rows[i];
      const name = (r.name || "").trim();
      const address = (r.address || "").trim() || null;
      const contactPerson = (r.contact_person || "").trim() || null;
      const contactEmail = (r.contact_email || "").trim() || null;
      const contactPhone = (r.contact_phone || "").trim() || null;
      const slotsRaw = (r.slots || "").trim();
      const slots = slotsRaw ? Number(slotsRaw) : null;

      const fail = (field: string, message: string) => {
        errors.push({ row: rowNo, field, message });
        planned.push({ rowNo, entityKind: "company", entityId: null, action: "error", payload: {}, errorField: field, error: message });
      };

      if (name.length < 2 || name.length > 150) { fail("name", "Company name must be 2 to 150 characters."); continue; }
      if (contactEmail && !EMAIL_RE.test(contactEmail)) { fail("contact_email", "Contact email is not valid."); continue; }
      if (slots !== null && (!Number.isInteger(slots) || slots < 0)) { fail("slots", "Slots must be a non-negative integer."); continue; }
      if (seenNames.has(name.toLowerCase())) { fail("name", "Duplicate company name in file."); continue; }
      seenNames.add(name.toLowerCase());

      const existingId = existingCos.get(name.toLowerCase()) ?? null;
      planned.push({
        rowNo,
        entityKind: "company",
        entityId: existingId ? String(existingId) : null,
        action: existingId ? "update" : "insert",
        payload: { name, address, contact_person: contactPerson, contact_email: contactEmail, contact_phone: contactPhone, slots },
      });
    }
  } else if (input.kind === "deployments") {
    // Scope-filtered student set for non-admins
    let allowedStudents: Set<string> | null = null;
    if (input.actor.role !== "admin") {
      const scopeSql = traineeScopeSql(input.scope, "s", 0);
      const scoped = await pool.query<{ student_id: string }>(
        `SELECT s.student_id FROM students s WHERE ${scopeSql.sql}`,
        scopeSql.values
      );
      allowedStudents = new Set(scoped.rows.map((r) => r.student_id));
    }
    const allStudents = new Set(
      (await pool.query<{ student_id: string }>(`SELECT student_id FROM students`)).rows.map((r) => r.student_id)
    );
    const companiesByName = new Map<string, number>();
    for (const c of (await pool.query<{ id: number; name: string }>(`SELECT id, name FROM companies`)).rows) {
      companiesByName.set(c.name.trim().toLowerCase(), c.id);
      companiesByName.set(String(c.id), c.id);
    }
    const deptsByCompany = new Map<number, number>();
    for (const d of (await pool.query<{ id: number; company_id: number }>(`SELECT id, company_id FROM departments ORDER BY id ASC`)).rows) {
      if (!deptsByCompany.has(d.company_id)) deptsByCompany.set(d.company_id, d.id);
    }

    for (let i = 0; i < rows.length; i++) {
      const rowNo = i + 2;
      const r = rows[i];
      const studentId = (r.student_id || "").trim();
      const companyKey = (r.company_id || r.company || "").trim();
      const companyId = companiesByName.get(companyKey.toLowerCase()) ?? null;
      const deptId = r.department_id ? Number(r.department_id) : companyId ? deptsByCompany.get(companyId) ?? null : null;
      const supervisorId = (r.supervisor_id || "").trim() || null;
      const requiredHours = r.required_hours ? Number(r.required_hours) : 180;
      const startDate = (r.start_date || "").trim() || new Date().toISOString().slice(0, 10);

      const fail = (field: string, message: string) => {
        errors.push({ row: rowNo, field, message });
        planned.push({ rowNo, entityKind: "deployment", entityId: null, action: "error", payload: {}, errorField: field, error: message });
      };

      if (!studentId || !allStudents.has(studentId)) { fail("student_id", "Student not found."); continue; }
      if (allowedStudents !== null && !allowedStudents.has(studentId)) { fail("student_id", "Student is outside your scope."); continue; }
      if (!companyId) { fail("company", "Company not found."); continue; }
      if (!deptId) { fail("department_id", "Company has no department."); continue; }
      if (!Number.isInteger(requiredHours) || requiredHours < 0) { fail("required_hours", "Invalid required hours."); continue; }

      planned.push({
        rowNo,
        entityKind: "deployment",
        entityId: null,
        action: "insert",
        payload: {
          student_id: studentId,
          company_id: companyId,
          department_id: deptId,
          supervisor_id: supervisorId,
          required_hours: requiredHours,
          start_date: startDate,
        },
      });
    }
  }

  const rowsOk = planned.filter((p) => p.action !== "error").length;
  const rowsFailed = planned.filter((p) => p.action === "error").length;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO import_batches (
         kind, file_name, file_sha256, idempotency_key, status,
         rows_total, rows_ok, rows_failed, created_by_role, created_by_id
       )
       VALUES ($1, $2, $3, $4, 'dry_run', $5, $6, $7, $8, $9)
       RETURNING id`,
      [
        input.kind,
        input.fileName.slice(0, 200),
        fileSha256,
        input.idempotencyKey,
        planned.length,
        rowsOk,
        rowsFailed,
        input.actor.role,
        input.actor.id,
      ]
    );
    const batchId = inserted.rows[0].id;
    for (const p of planned) {
      await client.query(
        `INSERT INTO import_batch_rows (batch_id, row_no, entity_kind, entity_id, action, payload, error_field, error)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
        [batchId, p.rowNo, p.entityKind, p.entityId, p.action, JSON.stringify(p.payload), p.errorField ?? null, p.error ?? null]
      );
    }
    await client.query("COMMIT");
    return {
      batchId,
      kind: input.kind,
      status: "dry_run",
      rowsTotal: planned.length,
      rowsOk,
      rowsFailed,
      errors,
      replayed: false,
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/*
|--------------------------------------------------------------------------
| COMMIT (called by pg-boss job `imports.commit`)
|--------------------------------------------------------------------------
*/

export async function commitImportBatch(pool: Pool, batchId: string): Promise<{ status: string; committedRows: number }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const batchRes = await client.query<{
      id: string;
      kind: ImportKind;
      status: string;
      created_by_role: string;
      created_by_id: string;
    }>(`SELECT id, kind, status, created_by_role, created_by_id FROM import_batches WHERE id = $1 FOR UPDATE`, [batchId]);
    if (batchRes.rows.length === 0) {
      await client.query("ROLLBACK");
      throw new Error("Import batch not found.");
    }
    const batch = batchRes.rows[0];
    if (batch.status === "committed") {
      await client.query("COMMIT");
      return { status: "committed", committedRows: 0 };
    }
    if (batch.status !== "dry_run" && batch.status !== "committing") {
      await client.query("ROLLBACK");
      throw new Error(`Batch cannot be committed from status '${batch.status}'.`);
    }

    const rowRes = await client.query<{
      id: number;
      row_no: number;
      entity_kind: string;
      entity_id: string | null;
      action: "insert" | "update";
      payload: Record<string, unknown>;
    }>(
      `SELECT id, row_no, entity_kind, entity_id, action, payload
       FROM import_batch_rows
       WHERE batch_id = $1 AND action IN ('insert', 'update')
       ORDER BY row_no ASC`,
      [batchId]
    );

    let committedRows = 0;
    for (const r of rowRes.rows) {
      const p = r.payload;
      if (batch.kind === "students") {
        if (r.action === "insert") {
          const otpHash = await bcrypt.hash(generateOneTimePassword(), BCRYPT_ROUNDS);
          await client.query(
            `INSERT INTO students (student_id, name, email, password, campus_id, required_hours, must_change_password)
             VALUES ($1, $2, $3, $4, $5, $6, TRUE)`,
            [p.student_id, p.name, p.email, otpHash, p.campus_id, p.required_hours]
          );
          markOtpIssued("student", String(p.student_id));
        } else {
          const before = (
            await client.query(
              `SELECT student_id, name, email, campus_id, required_hours FROM students WHERE student_id = $1`,
              [p.student_id]
            )
          ).rows[0];
          await client.query(`UPDATE import_batch_rows SET before = $2::jsonb WHERE id = $1`, [r.id, JSON.stringify(before ?? {})]);
          await client.query(
            `UPDATE students SET name = $2, email = $3, campus_id = $4, required_hours = $5 WHERE student_id = $1`,
            [p.student_id, p.name, p.email, p.campus_id, p.required_hours]
          );
        }
      } else if (batch.kind === "supervisors") {
        if (r.action === "insert") {
          const otpHash = await bcrypt.hash(generateOneTimePassword(), BCRYPT_ROUNDS);
          await client.query(
            `INSERT INTO supervisors (supervisor_id, name, email, password, company, position, must_change_password)
             VALUES ($1, $2, $3, $4, $5, $6, TRUE)`,
            [p.supervisor_id, p.name, p.email, otpHash, p.company ?? null, p.position ?? null]
          );
          markOtpIssued("supervisor", String(p.supervisor_id));
        } else {
          const before = (
            await client.query(
              `SELECT supervisor_id, name, email, company, position FROM supervisors WHERE supervisor_id = $1`,
              [p.supervisor_id]
            )
          ).rows[0];
          await client.query(`UPDATE import_batch_rows SET before = $2::jsonb WHERE id = $1`, [r.id, JSON.stringify(before ?? {})]);
          await client.query(
            `UPDATE supervisors SET name = $2, email = $3, company = $4, position = $5 WHERE supervisor_id = $1`,
            [p.supervisor_id, p.name, p.email, p.company ?? null, p.position ?? null]
          );
        }
      } else if (batch.kind === "companies") {
        if (r.action === "insert") {
          const ins = await client.query<{ id: number }>(
            `INSERT INTO companies (name, address, contact_person, contact_email, contact_phone, slots)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
            [p.name, p.address ?? null, p.contact_person ?? null, p.contact_email ?? null, p.contact_phone ?? null, p.slots ?? null]
          );
          await client.query(`UPDATE import_batch_rows SET entity_id = $2 WHERE id = $1`, [r.id, String(ins.rows[0].id)]);
        } else {
          const id = Number(r.entity_id);
          const before = (
            await client.query(
              `SELECT id, name, address, contact_person, contact_email, contact_phone, slots FROM companies WHERE id = $1`,
              [id]
            )
          ).rows[0];
          await client.query(`UPDATE import_batch_rows SET before = $2::jsonb WHERE id = $1`, [r.id, JSON.stringify(before ?? {})]);
          await client.query(
            `UPDATE companies SET name = $2, address = $3, contact_person = $4, contact_email = $5, contact_phone = $6, slots = $7, updated_at = NOW() WHERE id = $1`,
            [id, p.name, p.address ?? null, p.contact_person ?? null, p.contact_email ?? null, p.contact_phone ?? null, p.slots ?? null]
          );
        }
      } else if (batch.kind === "deployments") {
        const ins = await client.query<{ id: number }>(
          `INSERT INTO deployments (student_id, company_id, department_id, supervisor_id, required_hours, start_date, status, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, 'deployed', $7) RETURNING id`,
          [p.student_id, p.company_id, p.department_id, p.supervisor_id ?? null, p.required_hours, p.start_date, batch.created_by_id]
        );
        await client.query(`UPDATE import_batch_rows SET entity_id = $2 WHERE id = $1`, [r.id, String(ins.rows[0].id)]);
      }
      committedRows++;
    }

    await client.query(
      `UPDATE import_batches SET status = 'committed', committed_at = NOW(), error_summary = NULL WHERE id = $1`,
      [batchId]
    );
    await client.query(
      `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
       VALUES ($1, $2, 'import_batch_committed', 'import_batch', $3, $4::jsonb)`,
      [batch.created_by_role, batch.created_by_id, batchId, JSON.stringify({ kind: batch.kind, committed_rows: committedRows })]
    );
    await client.query("COMMIT");
    return { status: "committed", committedRows };
  } catch (err) {
    await client.query("ROLLBACK");
    await pool
      .query(`UPDATE import_batches SET status = 'failed', error_summary = $2 WHERE id = $1`, [
        batchId,
        err instanceof Error ? err.message.slice(0, 500) : "Import commit failed",
      ])
      .catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/*
|--------------------------------------------------------------------------
| UNDO (with dependent-record safety check — Review Focus #5)
|--------------------------------------------------------------------------
*/

async function findBlockingRows(
  client: PoolClient,
  kind: ImportKind,
  insertedRows: Array<{ row_no: number; entity_kind: string; entity_id: string | null; payload: Record<string, unknown> }>
): Promise<BlockingRow[]> {
  const blocking: BlockingRow[] = [];
  for (const r of insertedRows) {
    if (!r.entity_id) continue;
    if (kind === "students") {
      const att = await client.query(`SELECT 1 FROM attendance WHERE student_id = $1 LIMIT 1`, [r.entity_id]);
      if (att.rows.length > 0) {
        blocking.push({ row: r.row_no, entityKind: "student", entityId: r.entity_id, reason: "Student already has attendance logs." });
        continue;
      }
      const doc = await client.query(`SELECT 1 FROM documents WHERE student_id = $1 LIMIT 1`, [r.entity_id]);
      if (doc.rows.length > 0) {
        blocking.push({ row: r.row_no, entityKind: "student", entityId: r.entity_id, reason: "Student already has uploaded documents." });
        continue;
      }
      const dep = await client.query(
        `SELECT 1 FROM deployments WHERE student_id = $1 AND status IN ('deployed', 'completed') LIMIT 1`,
        [r.entity_id]
      );
      if (dep.rows.length > 0) {
        blocking.push({ row: r.row_no, entityKind: "student", entityId: r.entity_id, reason: "Student has an active or completed deployment." });
      }
    } else if (kind === "supervisors") {
      const stu = await client.query(`SELECT 1 FROM students WHERE supervisor_id = $1 LIMIT 1`, [r.entity_id]);
      if (stu.rows.length > 0) {
        blocking.push({ row: r.row_no, entityKind: "supervisor", entityId: r.entity_id, reason: "Supervisor is assigned to students." });
        continue;
      }
      const dep = await client.query(`SELECT 1 FROM deployments WHERE supervisor_id = $1 LIMIT 1`, [r.entity_id]);
      if (dep.rows.length > 0) {
        blocking.push({ row: r.row_no, entityKind: "supervisor", entityId: r.entity_id, reason: "Supervisor is assigned to deployments." });
      }
    } else if (kind === "companies") {
      const cid = Number(r.entity_id);
      const dep = await client.query(`SELECT 1 FROM deployments WHERE company_id = $1 LIMIT 1`, [cid]);
      if (dep.rows.length > 0) {
        blocking.push({ row: r.row_no, entityKind: "company", entityId: r.entity_id, reason: "Company has deployments." });
        continue;
      }
      const stu = await client.query(`SELECT 1 FROM students WHERE company_id = $1 LIMIT 1`, [cid]);
      if (stu.rows.length > 0) {
        blocking.push({ row: r.row_no, entityKind: "company", entityId: r.entity_id, reason: "Company is linked to students." });
      }
    } else if (kind === "deployments") {
      const studentId = typeof r.payload.student_id === "string" ? r.payload.student_id : null;
      if (studentId) {
        const att = await client.query(`SELECT 1 FROM attendance WHERE student_id = $1 LIMIT 1`, [studentId]);
        if (att.rows.length > 0) {
          blocking.push({ row: r.row_no, entityKind: "deployment", entityId: r.entity_id, reason: "Trainee already logged attendance hours." });
        }
      }
    }
  }
  return blocking;
}

export async function undoImportBatch(
  pool: Pool,
  batchId: string,
  actor: { role: string; id: string }
): Promise<{ ok: true; undoneRows: number } | { ok: false; status: number; message: string; blockingRows?: BlockingRow[] }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const batchRes = await client.query<{ id: string; kind: ImportKind; status: string }>(
      `SELECT id, kind, status FROM import_batches WHERE id = $1 FOR UPDATE`,
      [batchId]
    );
    if (batchRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return { ok: false, status: 404, message: "Import batch not found." };
    }
    const batch = batchRes.rows[0];
    if (batch.status !== "committed") {
      await client.query("ROLLBACK");
      return { ok: false, status: 409, message: `Only committed batches can be undone (current status: ${batch.status}).` };
    }

    const rowsRes = await client.query<{
      id: number;
      row_no: number;
      entity_kind: string;
      entity_id: string | null;
      action: "insert" | "update";
      payload: Record<string, unknown>;
      before: Record<string, unknown> | null;
    }>(
      `SELECT id, row_no, entity_kind, entity_id, action, payload, before
       FROM import_batch_rows
       WHERE batch_id = $1 AND action IN ('insert', 'update')
       ORDER BY row_no DESC`,
      [batchId]
    );

    const inserts = rowsRes.rows.filter((r) => r.action === "insert");
    const blockingRows = await findBlockingRows(client, batch.kind, inserts);
    if (blockingRows.length > 0) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        status: 409,
        message: "Cannot undo this import because one or more created records already have dependent activity.",
        blockingRows,
      };
    }

    let undoneRows = 0;
    for (const r of rowsRes.rows) {
      if (r.action === "insert" && r.entity_id) {
        if (batch.kind === "students") {
          await client.query(`DELETE FROM students WHERE student_id = $1`, [r.entity_id]);
        } else if (batch.kind === "supervisors") {
          await client.query(`DELETE FROM supervisors WHERE supervisor_id = $1`, [r.entity_id]);
        } else if (batch.kind === "companies") {
          await client.query(`DELETE FROM companies WHERE id = $1`, [Number(r.entity_id)]);
        } else if (batch.kind === "deployments") {
          await client.query(`DELETE FROM deployments WHERE id = $1`, [Number(r.entity_id)]);
        }
        undoneRows++;
      } else if (r.action === "update" && r.before) {
        const b = r.before;
        if (batch.kind === "students" && b.student_id) {
          await client.query(
            `UPDATE students SET name = $2, email = $3, campus_id = $4, required_hours = $5 WHERE student_id = $1`,
            [b.student_id, b.name, b.email, b.campus_id, b.required_hours]
          );
        } else if (batch.kind === "supervisors" && b.supervisor_id) {
          await client.query(
            `UPDATE supervisors SET name = $2, email = $3, company = $4, position = $5 WHERE supervisor_id = $1`,
            [b.supervisor_id, b.name, b.email, b.company ?? null, b.position ?? null]
          );
        } else if (batch.kind === "companies" && b.id) {
          await client.query(
            `UPDATE companies SET name = $2, address = $3, contact_person = $4, contact_email = $5, contact_phone = $6, slots = $7, updated_at = NOW() WHERE id = $1`,
            [b.id, b.name, b.address ?? null, b.contact_person ?? null, b.contact_email ?? null, b.contact_phone ?? null, b.slots ?? null]
          );
        }
        undoneRows++;
      }
    }

    await client.query(`UPDATE import_batches SET status = 'undone', undone_at = NOW() WHERE id = $1`, [batchId]);
    await client.query(
      `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
       VALUES ($1, $2, 'import_batch_undone', 'import_batch', $3, $4::jsonb)`,
      [actor.role, actor.id, batchId, JSON.stringify({ kind: batch.kind, undone_rows: undoneRows })]
    );
    await client.query("COMMIT");
    return { ok: true, undoneRows };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
