// The upload guard for Word templates (Design A §5 steps 1-3 and 5). No database needed.
const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

require("tsx/cjs");
const { inspectDocx, scanFile } = require("../src/templates/guard");
const fx = require("./fixtures/templates/build-fixtures.cjs");

const rejects = (bytes, reason) => {
  const result = inspectDocx(bytes);
  assert.equal(result.ok, false, `expected ${reason}, the guard accepted the file`);
  assert.equal(result.reason, reason, result.detail);
  assert.equal(typeof result.detail, "string");
  assert.ok(result.detail.length > 0);
};

describe("inspectDocx", () => {
  it("accepts a small clean .docx and lists its entries", () => {
    const result = inspectDocx(fx.cleanDocx());
    assert.equal(result.ok, true, result.detail);
    assert.ok(result.entries.includes("word/document.xml"));
    assert.ok(result.entries.includes("[Content_Types].xml"));
  });

  it("rejects a .docm content type", () => rejects(fx.docmContentType(), "wrong_content_type"));
  it("rejects word/vbaProject.bin", () => rejects(fx.vbaProject(), "macro"));
  it("rejects word/embeddings/oleObject1.bin", () => rejects(fx.oleEmbedding(), "ole"));
  it("rejects word/activeX/activeX1.xml", () => rejects(fx.activeX(), "activex"));
  it('rejects an external image (TargetMode="External", no hyperlink)', () =>
    rejects(fx.externalImage(), "external_relationship"));
  it("rejects an attachedTemplate pointing to http://", () => rejects(fx.remoteTemplate(), "remote_template"));
  it("rejects w:altChunk", () => rejects(fx.altChunk(), "alt_chunk"));
  it("rejects customXml carrying a script", () => rejects(fx.customXmlScript(), "macro"));

  it("rejects an 11 MB file", () => {
    const bytes = fx.oversized();
    assert.ok(bytes.length > 11 * 1024 * 1024 - 1024);
    rejects(bytes, "too_large");
  });

  it("rejects 501 entries", () => rejects(fx.tooManyEntries(), "too_many_entries"));

  it("rejects a 1 KB entry expanding to 200 KB (ratio about 200)", () => rejects(fx.zipBomb(), "zip_bomb"));
  it("rejects an entry named ../evil.xml", () => rejects(fx.pathTraversal(), "path_traversal"));
  it("rejects a PNG renamed .docx", () => rejects(fx.pngRenamed(), "not_zip"));

  it("the 24 official forms pass the guard", () => {
    const dir = path.resolve(__dirname, "../../docs/ojt-processes");
    const forms = fs.readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".docx"));
    assert.equal(forms.length, 24);
    for (const name of forms) {
      const result = inspectDocx(new Uint8Array(fs.readFileSync(path.join(dir, name))));
      assert.equal(result.ok, true, `${name}: ${result.reason} ${result.detail}`);
    }
  });
});

describe("inspectDocx reads XML as XML (review round 1, C1/I1)", () => {
  it("decodes character references: TargetMode=\"Ext&#101;rnal\"", () =>
    rejects(fx.charRefTargetMode(), "external_relationship"));
  it("respects quotes: a '>' inside Target before TargetMode", () =>
    rejects(fx.gtInAttributeValue(), "external_relationship"));
  it('trims the value: TargetMode=" External "', () => rejects(fx.spacedTargetMode(), "external_relationship"));
  it("rejects a UTF-16 part", () => rejects(fx.utf16Rels(), "bad_xml"));
  it("rejects a part that declares an encoding other than UTF-8", () => rejects(fx.declaredEncoding(), "bad_xml"));
  it("rejects <!DOCTYPE> / <!ENTITY>", () => rejects(fx.doctypeRels(), "dtd"));
  it("rejects an undefined entity reference", () => rejects(fx.undefinedEntity(), "bad_xml"));
  it("rejects an attribute given twice", () => rejects(fx.duplicateAttribute(), "bad_xml"));
  it("reads every part whose content type is XML, whatever its name", () =>
    rejects(fx.xmlPartByContentType(), "alt_chunk"));
  it("requires _rels/.rels to point the office document at the main part", () =>
    rejects(fx.wrongOfficeDocument(), "wrong_content_type"));
});

describe("inspectDocx checks the zip itself (review round 1, I2/M6)", () => {
  it("rejects an entry that inflates past its declared size", () => rejects(fx.sizeLie(), "zip_bomb"));
  it("rejects an entry whose CRC does not match", () => rejects(fx.crcMismatch(), "not_zip"));
  it("rejects two entries with the same name", () => rejects(fx.duplicateName(), "path_traversal"));
  it("rejects names that differ only in case", () => rejects(fx.caseVariantNames(), "path_traversal"));
  it("rejects a backslash in a name", () => rejects(fx.backslashName(), "path_traversal"));
  it("rejects an absolute name", () => rejects(fx.absoluteName(), "path_traversal"));
  it("rejects more than 50 MB uncompressed in all", () => {
    const bytes = fx.overTotal();
    assert.ok(bytes.length < 10 * 1024 * 1024);
    rejects(bytes, "zip_bomb");
  });
  it("rejects a compression method other than stored or deflate", () => rejects(fx.unknownCompression(), "not_zip"));
  it("rejects Word/VBAPROJECT.BIN (any case)", () => rejects(fx.upperVbaProject(), "macro"));
  it("rejects a vbaProject content type", () => rejects(fx.vbaContentType(), "wrong_content_type"));
  it("rejects an attachedTemplate at file://host/", () => rejects(fx.fileHostTemplate(), "remote_template"));
  it("rejects an attachedTemplate on a UNC share", () => rejects(fx.uncTemplate(), "remote_template"));
});

describe("inspectDocx, review round 2 (N1/N2)", () => {
  it("rejects a directory record hidden by lowering the entry count", () => rejects(fx.hiddenRecord(), "not_zip"));
  it("rejects data after the end of the zip", () => rejects(fx.trailingData(), "not_zip"));
  it("accepts an SVG picture with a DOCTYPE (pictures are not read as document XML)", () => {
    const result = inspectDocx(fx.svgPicture(fx.SVG_WITH_DOCTYPE));
    assert.equal(result.ok, true, result.detail);
  });
  it("rejects an SVG picture with <script>", () => rejects(fx.svgPicture(fx.SVG_WITH_SCRIPT), "script_in_image"));
  it("rejects an SVG picture with <foreignObject>", () =>
    rejects(fx.svgPicture(fx.SVG_WITH_FOREIGN_OBJECT), "script_in_image"));
  it("rejects an SVG picture with an event handler", () => rejects(fx.svgPicture(fx.SVG_WITH_ONLOAD), "script_in_image"));
});

describe("scanFile", () => {
  it("treats an unset TEMPLATE_AV_SCAN as off", async () => {
    assert.equal(await scanFile(fx.cleanDocx(), { env: {} }), "skipped");
  });

  it("treats any value other than on/off as on (fails closed)", async () => {
    const env = { TEMPLATE_AV_SCAN: "yes" };
    assert.equal(await scanFile(fx.cleanDocx(), { env, scanner: async () => "clean" }), "clean");
    assert.equal(await scanFile(fx.cleanDocx(), { env, scanner: async () => { throw new Error("down"); } }), "infected");
  });

  const bytes = fx.cleanDocx();

  it("returns skipped when TEMPLATE_AV_SCAN=off", async () => {
    assert.equal(await scanFile(bytes, { env: { TEMPLATE_AV_SCAN: "off" } }), "skipped");
  });

  it("fails closed when on and no scanner is available", async () => {
    const missing = async () => {
      throw Object.assign(new Error("spawn clamdscan ENOENT"), { code: "ENOENT" });
    };
    assert.equal(await scanFile(bytes, { env: { TEMPLATE_AV_SCAN: "on" }, scanner: missing }), "infected");
  });

  it("passes the scanner's answer through when on", async () => {
    assert.equal(await scanFile(bytes, { env: { TEMPLATE_AV_SCAN: "on" }, scanner: async () => "clean" }), "clean");
    assert.equal(await scanFile(bytes, { env: { TEMPLATE_AV_SCAN: "on" }, scanner: async () => "infected" }), "infected");
  });
});
