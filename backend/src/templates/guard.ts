import { spawn } from "node:child_process";
import { strFromU8, unzipSync } from "fflate";

// The upload guard for Word templates (Design A §5, steps 1-3 and 5).
//
// inspectDocx() reads the file in memory only, nothing is written to disk. It
// first reads the zip's directory without unpacking anything, checks the
// sizes, the count and the names, and only then unpacks the XML parts (whose
// total is already known to be at most 50 MB) to read the content types,
// the relationships and the body. Pictures are never unpacked.
//
// The type check on the file name (.docx) is the upload route's job: this
// function sees bytes only, and the name is discarded after upload.

export type GuardReason =
  | "not_zip"
  | "macro"
  | "ole"
  | "activex"
  | "external_relationship"
  | "remote_template"
  | "alt_chunk"
  | "too_large"
  | "too_many_entries"
  | "zip_bomb"
  | "path_traversal"
  | "wrong_content_type";

export type GuardResult = { ok: true; entries: string[] } | { ok: false; reason: GuardReason; detail: string };

export const GUARD_LIMITS = {
  maxFileBytes: 10 * 1024 * 1024,
  maxEntries: 500,
  maxUncompressedBytes: 50 * 1024 * 1024,
  maxEntryRatio: 100,
} as const;

const WORD_MAIN = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
/** Content types that mean macros, templates or embedded code. */
const FORBIDDEN_CONTENT_TYPE = /macroEnabled|template\.main|vbaProject|vbaData|keyMapCustomizations|attachedToolbars|activeX|oleObject/i;
/** A Word template on the author's own drive (file:///C:\...). Word leaves these in
 *  files saved from a .dot; opening one makes no network request. Anything else
 *  (http, https, UNC shares, file://host/) is remote. */
const LOCAL_TEMPLATE = /^file:\/\/\/[A-Za-z]:[\\/]/;

const fail = (reason: GuardReason, detail: string): GuardResult => ({ ok: false, reason, detail });

type Entry = { name: string; size: number; originalSize: number; compression: number };

class TooManyEntries extends Error {}

function badName(name: string): boolean {
  if (!name || name.includes("\0") || name.includes("\\")) return true;
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) return true;
  return name.split("/").some((segment) => segment === "..");
}

/** The kind of active content an entry's name says it is, if any. */
function activeContent(name: string): { reason: GuardReason; detail: string } | null {
  const lower = name.toLowerCase();
  if (/(^|\/)vbaproject\.bin$/.test(lower) || /(^|\/)vbadata\.xml$/.test(lower)) return { reason: "macro", detail: `macro project ${name}` };
  if (/(^|\/)activex\//.test(lower)) return { reason: "activex", detail: `ActiveX control ${name}` };
  if (/(^|\/)embeddings\//.test(lower) || lower.includes("oleobject")) return { reason: "ole", detail: `embedded object ${name}` };
  if (lower.endsWith(".bin")) return { reason: "ole", detail: `binary part ${name}` };
  return null;
}

/** Attribute values of each start tag named `tag` (any namespace prefix). */
function tags(xml: string, tag: string): Array<Record<string, string>> {
  const out: Array<Record<string, string>> = [];
  const re = new RegExp(`<(?:[\\w.-]+:)?${tag}\\b([^>]*)>`, "g");
  for (const match of xml.matchAll(re)) {
    const attrs: Record<string, string> = {};
    for (const a of match[1].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = a[2] ?? a[3] ?? "";
    out.push(attrs);
  }
  return out;
}

export function inspectDocx(bytes: Uint8Array): GuardResult {
  if (bytes.length > GUARD_LIMITS.maxFileBytes) {
    return fail("too_large", `file is ${bytes.length} bytes, the limit is ${GUARD_LIMITS.maxFileBytes}`);
  }
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    return fail("not_zip", "the file does not start with a zip header (PK\\x03\\x04)");
  }

  // 1. The directory only: the filter says no to every entry, so nothing is unpacked.
  const entries: Entry[] = [];
  try {
    unzipSync(bytes, {
      filter: (file) => {
        entries.push({ name: file.name, size: file.size, originalSize: file.originalSize, compression: file.compression });
        if (entries.length > GUARD_LIMITS.maxEntries) throw new TooManyEntries();
        return false;
      },
    });
  } catch (error) {
    if (error instanceof TooManyEntries) return fail("too_many_entries", `more than ${GUARD_LIMITS.maxEntries} entries`);
    return fail("not_zip", `the zip directory cannot be read: ${(error as Error).message}`);
  }
  if (entries.length === 0) return fail("not_zip", "the zip has no entries");

  const seen = new Set<string>();
  let total = 0;
  for (const entry of entries) {
    if (badName(entry.name)) return fail("path_traversal", `unsafe entry name ${JSON.stringify(entry.name)}`);
    const key = entry.name.toLowerCase();
    if (seen.has(key)) return fail("path_traversal", `entry name appears twice: ${entry.name}`);
    seen.add(key);
    if (entry.compression !== 0 && entry.compression !== 8) {
      return fail("not_zip", `${entry.name} uses compression method ${entry.compression}`);
    }
    if (entry.originalSize > entry.size * GUARD_LIMITS.maxEntryRatio && entry.originalSize > 0) {
      const ratio = entry.size ? Math.round(entry.originalSize / entry.size) : Infinity;
      return fail("zip_bomb", `${entry.name} expands ${entry.size} -> ${entry.originalSize} bytes (ratio ${ratio}, limit ${GUARD_LIMITS.maxEntryRatio})`);
    }
    total += entry.originalSize;
    if (total > GUARD_LIMITS.maxUncompressedBytes) {
      return fail("zip_bomb", `uncompressed total exceeds ${GUARD_LIMITS.maxUncompressedBytes} bytes`);
    }
  }
  for (const entry of entries) {
    const found = activeContent(entry.name);
    if (found) return fail(found.reason, found.detail);
  }

  // 2. Unpack the XML parts. Each is unpacked into a buffer of its declared size,
  //    so a part that lies about its size cannot grow past the 50 MB checked above.
  let parts: Record<string, Uint8Array>;
  try {
    parts = unzipSync(bytes, { filter: (file) => /\.(xml|rels)$/i.test(file.name) });
  } catch (error) {
    return fail("not_zip", `the zip cannot be unpacked: ${(error as Error).message}`);
  }
  const text = (name: string) => strFromU8(parts[name]);
  const names = Object.keys(parts);

  // Content types: only the WordprocessingML main document, nothing macro-enabled.
  if (!parts["[Content_Types].xml"]) return fail("wrong_content_type", "[Content_Types].xml is missing");
  const types = [...tags(text("[Content_Types].xml"), "Default"), ...tags(text("[Content_Types].xml"), "Override")];
  for (const t of types) {
    if (FORBIDDEN_CONTENT_TYPE.test(t.ContentType ?? "")) return fail("wrong_content_type", `content type ${t.ContentType} is not allowed`);
  }
  const mains = types.filter((t) => /\.main\+xml$/i.test(t.ContentType ?? ""));
  if (mains.length !== 1 || mains[0].ContentType !== WORD_MAIN) {
    return fail("wrong_content_type", `the main part must be a Word document (${WORD_MAIN}), found ${mains.map((t) => t.ContentType).join(", ") || "none"}`);
  }
  const mainPart = (mains[0].PartName ?? "").replace(/^\//, "");
  if (!mainPart || !parts[mainPart]) return fail("wrong_content_type", `the main document part ${mainPart || "(unnamed)"} is missing`);

  // Relationships: nothing that reaches outside the file.
  for (const name of names.filter((n) => /\.rels$/i.test(n))) {
    for (const rel of tags(text(name), "Relationship")) {
      const type = rel.Type ?? "";
      if (/\/aFChunk$/i.test(type)) return fail("alt_chunk", `${name} links an alternative-format chunk (${rel.Target})`);
      if ((rel.TargetMode ?? "").toLowerCase() !== "external") continue;
      if (/\/attachedTemplate$/i.test(type)) {
        if (LOCAL_TEMPLATE.test(rel.Target ?? "")) continue;
        return fail("remote_template", `${name} attaches a template from ${rel.Target}`);
      }
      return fail("external_relationship", `${name} links outside the file: ${rel.Target}`);
    }
  }

  // Bodies: no altChunk; customXml: no scripts.
  for (const name of names) {
    const xml = text(name);
    if (/<(?:[\w.-]+:)?altChunk\b/.test(xml)) return fail("alt_chunk", `${name} contains altChunk`);
    if (/^customxml\//i.test(name) && /<(?:[\w.-]+:)?script\b|javascript:|vbscript:/i.test(xml)) {
      return fail("macro", `${name} carries a script`);
    }
  }

  return { ok: true, entries: entries.map((e) => e.name) };
}

export type ScanResult = "clean" | "skipped" | "infected";
export type Scanner = (bytes: Uint8Array) => Promise<ScanResult>;

/** ClamAV's clamdscan reading the file on stdin: exit 0 clean, 1 infected, anything else an error. */
export const clamdscan: Scanner = (bytes) =>
  new Promise((resolve, reject) => {
    const child = spawn("clamdscan", ["--no-summary", "-"], { stdio: ["pipe", "ignore", "ignore"], timeout: 60_000 });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve("clean");
      else if (code === 1) resolve("infected");
      else reject(new Error(`clamdscan exited with ${code}`));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  });

/**
 * The virus scan hook. Off until ClamAV is added (D-05): TEMPLATE_AV_SCAN unset
 * or "off" returns "skipped". Any other value turns it on, and then it fails
 * closed: no scanner, a scanner error or any answer but "clean" is "infected".
 */
export async function scanFile(
  bytes: Uint8Array,
  options: { env?: NodeJS.ProcessEnv; scanner?: Scanner } = {}
): Promise<ScanResult> {
  const setting = (options.env ?? process.env).TEMPLATE_AV_SCAN?.trim().toLowerCase();
  if (!setting || setting === "off") return "skipped";
  try {
    const answer = await (options.scanner ?? clamdscan)(bytes);
    return answer === "clean" ? "clean" : "infected";
  } catch {
    return "infected";
  }
}
