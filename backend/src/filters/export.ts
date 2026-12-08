import { randomUUID } from "node:crypto";
import PizZip from "pizzip";
import type { Pool } from "pg";
import type { Scope } from "../auth/scope";
import { savePrivateFile, newStoredFileName } from "../services/privateFileStore";
import { buildQuery, describeSpec } from "./build";
import type { FilterRegistry, FilterSpec } from "./registry";

/*
|--------------------------------------------------------------------------
| UNIFIED FILTER EXPORTS: CSV & XLSX (Plan C Task 4)
|--------------------------------------------------------------------------
|
| Every export runs the exact same `buildQuery(..., { unpaged: true })`
| that powers the screen, so exported IDs always match screen IDs and
| never exceed the caller's Plan B scope.
|
| - First line states the active filter in plain words (`describeSpec`).
| - Saved to the private file store with a 1-hour expiry and owner check.
| - Every export writes an `export` row to the immutable `audit_log`.
|
*/

export type ExportFormat = "csv" | "xlsx";

export type ExportJobRecord = {
  id: string;
  registry: string;
  format: ExportFormat;
  state: "pending" | "completed" | "failed";
  actorRole: string;
  actorId: string;
  storedFileName?: string;
  downloadName?: string;
  contentType?: string;
  rowCount?: number;
  filterDescription?: string;
  error?: string;
  createdAt: number;
  expiresAt: number;
};

const EXPORT_TTL_MS = 60 * 60 * 1000; // 1 hour
const exportJobs = new Map<string, ExportJobRecord>();

export function getExportJob(id: string): ExportJobRecord | null {
  const job = exportJobs.get(id);
  if (!job) return null;
  if (Date.now() > job.expiresAt) {
    exportJobs.delete(id);
    return null;
  }
  return job;
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let s = value instanceof Date ? value.toISOString() : String(value);
  // Prevent CSV formula injection in spreadsheet apps
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function buildCsvBuffer(
  rows: Record<string, unknown>[],
  columns: string[],
  filterDescription: string
): Buffer {
  const lines: string[] = [];
  lines.push(csvCell(`Filter: ${filterDescription}`));
  lines.push(columns.map(csvCell).join(","));
  for (const row of rows) {
    lines.push(columns.map((c) => csvCell(row[c])).join(","));
  }
  return Buffer.from(lines.join("\r\n") + "\r\n", "utf8");
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function colLetter(idx: number): string {
  let n = idx + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function buildXlsxBuffer(
  rows: Record<string, unknown>[],
  columns: string[],
  filterDescription: string
): Buffer {
  const zip = new PizZip();
  const matrix: string[][] = [
    [`Filter: ${filterDescription}`],
    columns,
    ...rows.map((r) => columns.map((c) => (r[c] === null || r[c] === undefined ? "" : String(r[c])))),
  ];

  const sheetRows = matrix
    .map((cells, rIdx) => {
      const cellXml = cells
        .map(
          (val, cIdx) =>
            `<c r="${colLetter(cIdx)}${rIdx + 1}" t="inlineStr"><is><t>${xmlEscape(val)}</t></is></c>`
        )
        .join("");
      return `<row r="${rIdx + 1}">${cellXml}</row>`;
    })
    .join("");

  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`
  );
  zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Export" sheetId="1" r:id="rId1" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></sheets></workbook>`
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
  );
  zip.file(
    "xl/worksheets/sheet1.xml",
    `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`
  );

  return zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
}

export async function runFilterExport(
  pool: Pool,
  input: {
    jobId?: string;
    registry: FilterRegistry;
    spec: FilterSpec;
    scope: Scope;
    format: ExportFormat;
    columns?: string[];
    sort?: string;
    actor: { role: string; id: string };
  }
): Promise<ExportJobRecord> {
  const id = input.jobId || randomUUID();
  const now = Date.now();
  const job: ExportJobRecord = {
    id,
    registry: input.registry.name,
    format: input.format,
    state: "pending",
    actorRole: input.actor.role,
    actorId: input.actor.id,
    createdAt: now,
    expiresAt: now + EXPORT_TTL_MS,
  };
  exportJobs.set(id, job);

  try {
    const built = buildQuery(input.registry, input.spec, input.scope, {
      sort: input.sort,
      unpaged: true,
    });
    const rows = (await pool.query<Record<string, unknown>>(built.sql, built.values)).rows;
    const availableCols = rows.length > 0 ? Object.keys(rows[0]) : Object.keys(input.registry.dimensions);
    const columns =
      Array.isArray(input.columns) && input.columns.length > 0
        ? input.columns.filter((c) => availableCols.includes(c))
        : availableCols;
    const finalCols = columns.length > 0 ? columns : availableCols;
    const description = describeSpec(input.registry, input.spec);

    const isXlsx = input.format === "xlsx";
    const buffer = isXlsx
      ? buildXlsxBuffer(rows, finalCols, description)
      : buildCsvBuffer(rows, finalCols, description);
    const ext = isXlsx ? "xlsx" : "csv";
    const contentType = isXlsx
      ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      : "text/csv; charset=utf-8";
    const downloadName = `${input.registry.name}-export.${ext}`;
    const storedFileName = await savePrivateFile(
      { buffer, originalname: downloadName, mimetype: contentType, size: buffer.length } as Express.Multer.File,
      newStoredFileName(downloadName)
    );

    await pool.query(
      `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
       VALUES ($1, $2, 'export', $3, $4, $5::jsonb)`,
      [
        input.actor.role,
        input.actor.id,
        input.registry.name,
        id,
        JSON.stringify({ format: input.format, rows: rows.length, filter: description }),
      ]
    );

    job.state = "completed";
    job.storedFileName = storedFileName;
    job.downloadName = downloadName;
    job.contentType = contentType;
    job.rowCount = rows.length;
    job.filterDescription = description;
    return job;
  } catch (err) {
    job.state = "failed";
    job.error = err instanceof Error ? err.message : "Export failed";
    return job;
  }
}
