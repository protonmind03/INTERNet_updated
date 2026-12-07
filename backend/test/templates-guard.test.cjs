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

describe("scanFile", () => {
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
