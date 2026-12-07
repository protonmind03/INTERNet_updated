import { spawn } from "node:child_process";
import { crc32 } from "node:zlib";
import { Inflate } from "fflate";
import { logger } from "../services/logger";

// The upload guard for Word templates (Design A §5, steps 1-3 and 5).
//
// inspectDocx() works in memory only, nothing is written to disk:
//   1. It reads the zip's central directory itself (no unpacking) and checks
//      the size, the entry count, the names, each entry's ratio and the total.
//   2. It inflates every entry through a streaming inflater that stops the
//      moment an entry grows past its declared size, then checks the CRC. So a
//      header that lies about a size costs at most one small chunk of work.
//   3. It reads every XML part (by name or by content type) with a small,
//      strict XML reader: UTF-8 only, no DOCTYPE or ENTITY, quote-aware
//      attributes whose entity and character references are decoded before
//      anything is compared, no attribute given twice.
//   4. It checks content types, relationships, altChunk and customXml scripts
//      on what that reader returns.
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
  | "wrong_content_type"
  | "dtd"
  | "bad_xml"
  | "script_in_image";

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
 *  (http, https, UNC shares, file://host/) is remote. The store strips it (T4). */
const LOCAL_TEMPLATE = /^file:\/\/\/[A-Za-z]:[\\/]/;
/** Inflate input is pushed in pieces this size, so one push can produce at most ~16 MB
 *  (deflate tops out near 1032:1) before the size cap is checked. */
const INFLATE_CHUNK = 16 * 1024;

class Rejected extends Error {
  constructor(readonly reason: GuardReason, readonly detail: string) {
    super(detail);
  }
}
const reject = (reason: GuardReason, detail: string): never => {
  throw new Rejected(reason, detail);
};

// ---------------------------------------------------------------- the zip

type ZipEntry = {
  name: string;
  method: number;
  crc: number;
  size: number;
  originalSize: number;
  dataStart: number;
};

const u16 = (b: Uint8Array, at: number) => {
  if (at < 0 || at + 2 > b.length) reject("not_zip", "the zip is truncated");
  return b[at] | (b[at + 1] << 8);
};
const u32 = (b: Uint8Array, at: number) => {
  if (at < 0 || at + 4 > b.length) reject("not_zip", "the zip is truncated");
  return (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
};
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/** The central directory, cross-checked against each local header. */
function readZip(bytes: Uint8Array): ZipEntry[] {
  let eocd = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at--) {
    if (u32(bytes, at) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) reject("not_zip", "no end-of-central-directory record");
  const count = u16(bytes, eocd + 10);
  const directorySize = u32(bytes, eocd + 12);
  const directoryStart = u32(bytes, eocd + 16);
  const commentLength = u16(bytes, eocd + 20);
  let at = directoryStart;
  if (u16(bytes, eocd + 4) !== 0 || u16(bytes, eocd + 6) !== 0 || u16(bytes, eocd + 8) !== count) {
    reject("not_zip", "multi-disk zips are not accepted");
  }
  if (count === 0xffff || directoryStart === 0xffffffff || directorySize === 0xffffffff) reject("not_zip", "zip64 is not accepted");
  // The end record must close the file, and the directory must end where the end record begins:
  // no trailing data, and no bytes between the directory and the end record.
  if (eocd + 22 + commentLength !== bytes.length) reject("not_zip", "there is data after the end of the zip");
  if (directoryStart + directorySize !== eocd) reject("not_zip", "the central directory does not end at the end record");
  if (count > GUARD_LIMITS.maxEntries) reject("too_many_entries", `${count} entries, the limit is ${GUARD_LIMITS.maxEntries}`);
  if (count === 0) reject("not_zip", "the zip has no entries");

  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (at + 46 > eocd) reject("not_zip", "the central directory holds fewer records than the end record says");
    if (u32(bytes, at) !== 0x02014b50) reject("not_zip", "a central directory record is damaged");
    const flags = u16(bytes, at + 8);
    const method = u16(bytes, at + 10);
    const crc = u32(bytes, at + 16);
    const size = u32(bytes, at + 20);
    const originalSize = u32(bytes, at + 24);
    const nameLength = u16(bytes, at + 28);
    const local = u32(bytes, at + 42);
    if (at + 46 + nameLength > bytes.length) reject("not_zip", "the zip is truncated");
    const rawName = bytes.subarray(at + 46, at + 46 + nameLength);
    let name: string;
    try {
      name = flags & 0x800 ? new TextDecoder("utf-8", { fatal: true }).decode(rawName) : Buffer.from(rawName).toString("latin1");
    } catch {
      return reject("not_zip", "an entry name is not valid UTF-8");
    }
    if (flags & 0x1) reject("not_zip", `${name} is encrypted`);
    if (method !== 0 && method !== 8) reject("not_zip", `${name} uses compression method ${method}`);

    if (u32(bytes, local) !== 0x04034b50) reject("not_zip", `the local header of ${name} is damaged`);
    const localNameLength = u16(bytes, local + 26);
    const dataStart = local + 30 + localNameLength + u16(bytes, local + 28);
    if (u16(bytes, local + 8) !== method || !sameBytes(bytes.subarray(local + 30, local + 30 + localNameLength), rawName)) {
      reject("not_zip", `the local header of ${name} disagrees with the directory`);
    }
    if (dataStart + size > bytes.length) reject("not_zip", `${name} runs past the end of the file`);

    entries.push({ name, method, crc, size, originalSize, dataStart });
    at += 46 + nameLength + u16(bytes, at + 30) + u16(bytes, at + 32);
  }
  // Records past the count (a hidden entry) or a short directory both leave `at` off the end.
  if (at !== directoryStart + directorySize) {
    reject("not_zip", `the central directory holds records the entry count (${count}) does not cover`);
  }
  return entries;
}

function badName(name: string): boolean {
  if (!name || name.includes("\0") || name.includes("\\")) return true;
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) return true;
  return name.split("/").some((segment) => segment === "..");
}

/** The kind of active content an entry's name says it is, if any. */
function activeContent(name: string): [GuardReason, string] | null {
  const lower = name.toLowerCase();
  if (/(^|\/)vbaproject\.bin$/.test(lower) || /(^|\/)vbadata\.xml$/.test(lower)) return ["macro", `macro project ${name}`];
  if (/(^|\/)activex\//.test(lower)) return ["activex", `ActiveX control ${name}`];
  if (/(^|\/)embeddings\//.test(lower) || lower.includes("oleobject")) return ["ole", `embedded object ${name}`];
  if (lower.endsWith(".bin")) return ["ole", `binary part ${name}`];
  return null;
}

class SizeLie extends Error {}

/** Unpacks one entry, never producing more than its declared size, and checks its CRC. */
function unpack(bytes: Uint8Array, entry: ZipEntry): Uint8Array {
  const data = bytes.subarray(entry.dataStart, entry.dataStart + entry.size);
  let out: Uint8Array;
  if (entry.method === 0) {
    if (entry.size !== entry.originalSize) reject("not_zip", `${entry.name} is stored but its two sizes differ`);
    out = data;
  } else {
    out = new Uint8Array(entry.originalSize);
    let length = 0;
    const inflater = new Inflate((chunk) => {
      if (length + chunk.length > entry.originalSize) throw new SizeLie();
      out.set(chunk, length);
      length += chunk.length;
    });
    try {
      if (data.length === 0) inflater.push(new Uint8Array(0), true);
      for (let i = 0; i < data.length; i += INFLATE_CHUNK) {
        inflater.push(data.subarray(i, i + INFLATE_CHUNK), i + INFLATE_CHUNK >= data.length);
      }
    } catch (error) {
      if (error instanceof SizeLie) reject("zip_bomb", `${entry.name} inflates past its declared ${entry.originalSize} bytes`);
      reject("not_zip", `${entry.name} cannot be inflated: ${(error as Error).message}`);
    }
    if (length !== entry.originalSize) reject("not_zip", `${entry.name} inflates to ${length} bytes, not the declared ${entry.originalSize}`);
  }
  if (crc32(out) >>> 0 !== entry.crc) reject("not_zip", `${entry.name} fails its CRC check`);
  return out;
}

// ---------------------------------------------------------------- the XML

export type XmlElement = { name: string; local: string; attrs: Record<string, string> };

const NAMED_ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

/** Decodes the five predefined entities and character references; any other entity is refused. */
function decodeEntities(value: string, part: string): string {
  return value.replace(/&([^;&\s<]*);?/g, (match, ref: string) => {
    if (!match.endsWith(";")) reject("bad_xml", `${part}: a bare '&'`);
    if (ref in NAMED_ENTITIES) return NAMED_ENTITIES[ref];
    const code = /^#x[0-9a-f]+$/i.test(ref) ? parseInt(ref.slice(2), 16) : /^#[0-9]+$/.test(ref) ? parseInt(ref.slice(1), 10) : NaN;
    if (!Number.isFinite(code) || code < 1 || code > 0x10ffff) reject("bad_xml", `${part}: undefined entity ${match}`);
    return String.fromCodePoint(code);
  });
}

/**
 * Reads a part as UTF-8 XML and returns its start tags with decoded attributes and its
 * decoded text. Rejects anything this guard cannot read the same way Word would.
 */
export function readXml(bytes: Uint8Array, part: string): { elements: XmlElement[]; text: string } {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    reject("bad_xml", `${part} is UTF-16; only UTF-8 is accepted`);
  }
  let xml: string;
  try {
    xml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return reject("bad_xml", `${part} is not valid UTF-8`);
  }
  if (xml.includes("\0")) reject("bad_xml", `${part} contains NUL characters (UTF-16 without a BOM?)`);
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) reject("dtd", `${part} declares a DOCTYPE or ENTITY`);

  const elements: XmlElement[] = [];
  const text: string[] = [];
  let i = 0;
  const skipTo = (end: string, what: string) => {
    const at = xml.indexOf(end, i);
    if (at < 0) reject("bad_xml", `${part}: an unclosed ${what}`);
    const inside = xml.slice(i, at);
    i = at + end.length;
    return inside;
  };
  while (i < xml.length) {
    const open = xml.indexOf("<", i);
    if (open < 0) {
      text.push(decodeEntities(xml.slice(i), part));
      break;
    }
    text.push(decodeEntities(xml.slice(i, open), part));
    i = open;
    if (xml.startsWith("<!--", i)) {
      i += 4;
      skipTo("-->", "comment");
    } else if (xml.startsWith("<![CDATA[", i)) {
      i += 9;
      text.push(skipTo("]]>", "CDATA section"));
    } else if (xml.startsWith("<?", i)) {
      i += 2;
      const pi = skipTo("?>", "processing instruction");
      if (/^xml\s/i.test(pi)) {
        const encoding = /\bencoding\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(pi);
        const name = encoding ? (encoding[1] ?? encoding[2]).trim().toLowerCase() : "utf-8";
        if (name !== "utf-8" && name !== "utf8") reject("bad_xml", `${part} declares encoding ${name}; only UTF-8 is accepted`);
      }
    } else if (xml.startsWith("<!", i)) {
      reject("bad_xml", `${part}: an unexpected markup declaration`);
    } else if (xml.startsWith("</", i)) {
      i += 2;
      skipTo(">", "end tag");
    } else {
      i += 1;
      const nameMatch = /^[^\s/>=<"']+/.exec(xml.slice(i, i + 256));
      if (!nameMatch) reject("bad_xml", `${part}: a tag without a name`);
      const name = nameMatch![0];
      i += name.length;
      const attrs: Record<string, string> = {};
      for (;;) {
        while (i < xml.length && /\s/.test(xml[i])) i++;
        if (i >= xml.length) reject("bad_xml", `${part}: an unclosed <${name}>`);
        if (xml[i] === ">") {
          i++;
          break;
        }
        if (xml.startsWith("/>", i)) {
          i += 2;
          break;
        }
        const attrMatch = /^[^\s/>=<"']+/.exec(xml.slice(i, i + 256));
        if (!attrMatch) reject("bad_xml", `${part}: a malformed attribute in <${name}>`);
        const attr = attrMatch![0];
        i += attr.length;
        while (i < xml.length && /\s/.test(xml[i])) i++;
        if (xml[i] !== "=") reject("bad_xml", `${part}: attribute ${attr} in <${name}> has no value`);
        i++;
        while (i < xml.length && /\s/.test(xml[i])) i++;
        const quote = xml[i];
        if (quote !== '"' && quote !== "'") reject("bad_xml", `${part}: attribute ${attr} in <${name}> is not quoted`);
        const close = xml.indexOf(quote, i + 1);
        if (close < 0) reject("bad_xml", `${part}: attribute ${attr} in <${name}> is not closed`);
        const raw = xml.slice(i + 1, close);
        if (raw.includes("<")) reject("bad_xml", `${part}: a '<' inside attribute ${attr}`);
        if (Object.prototype.hasOwnProperty.call(attrs, attr)) reject("bad_xml", `${part}: attribute ${attr} given twice in <${name}>`);
        attrs[attr] = decodeEntities(raw, part);
        i = close + 1;
      }
      elements.push({ name, local: name.slice(name.indexOf(":") + 1), attrs });
    }
  }
  return { elements, text: text.join("") };
}

// ---------------------------------------------------------------- pictures

/**
 * Pictures are not read as document XML (an SVG logo may carry a DOCTYPE, and Word does
 * not expand a picture's entities into the document). But a picture that is text, which
 * in practice means SVG, must not carry script: <script>, <foreignObject>, an on* event
 * handler, a javascript: link, or an entity whose value holds markup (a way to build a
 * <script> tag the plain search would miss). Returns what was found, or null.
 */
function scriptInPicture(bytes: Uint8Array): string | null {
  let text: string;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder("utf-16le").decode(bytes);
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) text = new TextDecoder("utf-16be").decode(bytes);
  else text = new TextDecoder("utf-8").decode(bytes);
  if (!/^\s*</.test(text.replace(/^﻿/, ""))) return null; // a binary picture (PNG, JPEG, EMF...)
  const found =
    /<\s*(?:[\w.-]+:)?(?:script|foreignObject)\b/i.exec(text) ??
    /\son[a-z]+\s*=/i.exec(text) ??
    /javascript\s*:/i.exec(text);
  if (found) return JSON.stringify(found[0].slice(0, 40));
  // Entities: a plain internal value (Illustrator's <!ENTITY ns_svg "http://...">) is fine;
  // one holding markup or another reference, or an external (SYSTEM/PUBLIC) entity, is not.
  for (const entity of text.matchAll(/<!ENTITY\s+(%\s+)?[^\s"']+\s+(SYSTEM\b|PUBLIC\b)?[^"']*(["'])([^"']*)\3/gi)) {
    if (entity[2] || /[<&]/.test(entity[4])) return JSON.stringify(entity[0].slice(0, 60));
  }
  return null;
}

// ---------------------------------------------------------------- the guard

function check(bytes: Uint8Array): string[] {
  if (bytes.length > GUARD_LIMITS.maxFileBytes) {
    reject("too_large", `file is ${bytes.length} bytes, the limit is ${GUARD_LIMITS.maxFileBytes}`);
  }
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    reject("not_zip", "the file does not start with a zip header (PK\\x03\\x04)");
  }

  // 1. The directory: names, ratios, totals. Nothing is unpacked yet.
  const entries = readZip(bytes);
  const byLowerName = new Map<string, ZipEntry>();
  let total = 0;
  let compressed = 0;
  for (const entry of entries) {
    if (badName(entry.name)) reject("path_traversal", `unsafe entry name ${JSON.stringify(entry.name)}`);
    const key = entry.name.toLowerCase();
    if (byLowerName.has(key)) reject("path_traversal", `entry name appears twice (ignoring case): ${entry.name}`);
    byLowerName.set(key, entry);
    if (entry.originalSize > 0 && entry.originalSize > entry.size * GUARD_LIMITS.maxEntryRatio) {
      const ratio = entry.size ? Math.round(entry.originalSize / entry.size) : Infinity;
      reject("zip_bomb", `${entry.name} expands ${entry.size} -> ${entry.originalSize} bytes (ratio ${ratio}, limit ${GUARD_LIMITS.maxEntryRatio})`);
    }
    total += entry.originalSize;
    compressed += entry.size;
    if (total > GUARD_LIMITS.maxUncompressedBytes) reject("zip_bomb", `uncompressed total exceeds ${GUARD_LIMITS.maxUncompressedBytes} bytes`);
  }
  if (compressed > bytes.length) reject("zip_bomb", "entries overlap (their data is larger than the file)");
  for (const entry of entries) {
    const found = activeContent(entry.name);
    if (found) reject(found[0], found[1]);
  }

  // 2. Unpack everything, capped at each declared size; checks every CRC.
  const data = new Map<string, Uint8Array>();
  for (const entry of entries) {
    if (!entry.name.endsWith("/")) data.set(entry.name.toLowerCase(), unpack(bytes, entry));
  }

  // 3. Content types: only the WordprocessingML main document, nothing macro-enabled.
  const typesBytes = data.get("[content_types].xml");
  if (!typesBytes) reject("wrong_content_type", "[Content_Types].xml is missing");
  const types = readXml(typesBytes!, "[Content_Types].xml").elements.filter((e) => e.local === "Default" || e.local === "Override");
  for (const t of types) {
    const ct = (t.attrs.ContentType ?? "").trim();
    if (FORBIDDEN_CONTENT_TYPE.test(ct)) reject("wrong_content_type", `content type ${ct} is not allowed`);
  }
  const mains = types.filter((t) => /\.main\+xml$/i.test((t.attrs.ContentType ?? "").trim()));
  if (mains.length !== 1 || mains[0].attrs.ContentType.trim() !== WORD_MAIN || mains[0].local !== "Override") {
    reject("wrong_content_type", `the main part must be one Word document (${WORD_MAIN}), found ${mains.map((t) => t.attrs.ContentType).join(", ") || "none"}`);
  }
  const mainPart = (mains[0].attrs.PartName ?? "").trim().replace(/^\//, "");
  if (!mainPart || !data.has(mainPart.toLowerCase())) reject("wrong_content_type", `the main document part ${mainPart || "(unnamed)"} is missing`);

  // Each part's content type: its Override, else the Default for its extension.
  const overrideType = new Map<string, string>();
  const defaultType = new Map<string, string>();
  for (const t of types) {
    const ct = (t.attrs.ContentType ?? "").trim().toLowerCase();
    if (t.local === "Override") overrideType.set((t.attrs.PartName ?? "").trim().replace(/^\//, "").toLowerCase(), ct);
    else defaultType.set((t.attrs.Extension ?? "").trim().toLowerCase(), ct);
  }
  // Which parts are XML: .rels always; pictures (image/*) never, though an SVG picture is
  // searched for script; other parts by name (.xml) or by an XML content type.
  const parsed = new Map<string, { elements: XmlElement[]; text: string }>();
  for (const entry of entries) {
    const key = entry.name.toLowerCase();
    if (!data.has(key)) continue;
    const extension = key.includes(".") ? key.slice(key.lastIndexOf(".") + 1) : "";
    const contentType = overrideType.get(key) ?? defaultType.get(extension) ?? "";
    if (key.endsWith(".rels")) {
      parsed.set(entry.name, readXml(data.get(key)!, entry.name));
    } else if (contentType.startsWith("image/")) {
      const script = scriptInPicture(data.get(key)!);
      if (script) reject("script_in_image", `${entry.name} (${contentType}) contains ${script}`);
    } else if (key.endsWith(".xml") || /xml$/.test(contentType)) {
      parsed.set(entry.name, readXml(data.get(key)!, entry.name));
    }
  }

  // 4. Relationships: nothing that reaches outside the file.
  let officeDocuments = 0;
  for (const [name, { elements }] of parsed) {
    if (!/\.rels$/i.test(name)) continue;
    for (const rel of elements.filter((e) => e.local === "Relationship")) {
      const type = (rel.attrs.Type ?? "").trim();
      const target = (rel.attrs.Target ?? "").trim();
      const mode = (rel.attrs.TargetMode ?? "Internal").trim().toLowerCase();
      if (/\/aFChunk$/i.test(type)) reject("alt_chunk", `${name} links an alternative-format chunk (${target})`);
      if (mode !== "internal") {
        if (/\/attachedTemplate$/i.test(type)) {
          if (LOCAL_TEMPLATE.test(target)) continue;
          reject("remote_template", `${name} attaches a template from ${target}`);
        }
        reject("external_relationship", `${name} links outside the file: ${target}`);
      }
      if (name === "_rels/.rels" && /\/officeDocument$/i.test(type)) {
        officeDocuments++;
        if (target.replace(/^\//, "").toLowerCase() !== mainPart.toLowerCase()) {
          reject("wrong_content_type", `_rels/.rels points the office document at ${target}, not ${mainPart}`);
        }
      }
    }
  }
  if (officeDocuments !== 1) reject("wrong_content_type", `_rels/.rels has ${officeDocuments} office document relationships, not 1`);

  // 5. Bodies: no altChunk; customXml: no scripts.
  for (const [name, { elements, text }] of parsed) {
    if (elements.some((e) => e.local === "altChunk")) reject("alt_chunk", `${name} contains altChunk`);
    if (/^customxml\//i.test(name)) {
      const scripted =
        elements.some((e) => e.local.toLowerCase() === "script") ||
        /javascript:|vbscript:/i.test(text) ||
        elements.some((e) => Object.values(e.attrs).some((v) => /javascript:|vbscript:/i.test(v)));
      if (scripted) reject("macro", `${name} carries a script`);
    }
  }

  return entries.map((e) => e.name);
}

export function inspectDocx(bytes: Uint8Array): GuardResult {
  try {
    return { ok: true, entries: check(bytes) };
  } catch (error) {
    if (error instanceof Rejected) return { ok: false, reason: error.reason, detail: error.detail };
    return { ok: false, reason: "not_zip", detail: `the file cannot be read: ${(error as Error).message}` };
  }
}

// ---------------------------------------------------------------- the virus scan hook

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
 * or "off" returns "skipped"; "on" turns it on. Any other value is a typo, and
 * fails safe: it counts as on, with a warning. When on it fails closed: no
 * scanner, a scanner error or any answer but "clean" is "infected".
 */
export async function scanFile(
  bytes: Uint8Array,
  options: { env?: NodeJS.ProcessEnv; scanner?: Scanner } = {}
): Promise<ScanResult> {
  const setting = (options.env ?? process.env).TEMPLATE_AV_SCAN?.trim().toLowerCase();
  if (!setting || setting === "off") return "skipped";
  if (setting !== "on") logger.warn({ TEMPLATE_AV_SCAN: setting }, "TEMPLATE_AV_SCAN is neither on nor off; scanning as if on");
  try {
    const answer = await (options.scanner ?? clamdscan)(bytes);
    return answer === "clean" ? "clean" : "infected";
  } catch {
    return "infected";
  }
}
