/*
| The PSU form codes, revisions and dates the app prints
| (my-pwa/src/lib/psuForms.ts) must match the official forms in
| docs/ojt-processes/ (the source of truth, rule PR-001). Each official
| .docx states its code, revision and date in its page header.
|
| Needs no database or API. Replaced by the form template library
| (Workstream A) once every form is printed from there.
*/
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { unzipSync, strFromU8 } = require("fflate");

const repo = path.join(__dirname, "..", "..");
const formsDir = path.join(repo, "docs", "ojt-processes");
const registerFile = path.join(repo, "my-pwa", "src", "lib", "psuForms.ts");

/** Code, revision and date from one official form's page headers. */
function officialHeader(file) {
  const entries = unzipSync(fs.readFileSync(file), { filter: (f) => /^word\/header\d*\.xml$/.test(f.name) });
  const text = Object.values(entries)
    // Word splits text into runs ("FM-AA-INT-" + "01"): join runs, and
    // let only paragraph, cell and tab ends separate words.
    .map((bytes) => strFromU8(bytes).replace(/<\/w:p>|<\/w:tc>|<w:tab\/>/g, " ").replace(/<[^>]+>/g, ""))
    .join(" ")
    .replace(/\s+/g, " ");
  const code = text.match(/FM-AA-INT-\d+[a-c]?/)?.[0];
  const rev = text.match(/Rev\.\s*(\d+)/)?.[1];
  const date = text.match(/\d{2}-[A-Z][a-z]{2}-\d{4}/)?.[0];
  return { code, rev: rev === undefined ? undefined : `Rev. ${rev}`, date };
}

/** The register as printed by the app: { key: {code, rev, date} }. */
function appRegister() {
  const source = fs.readFileSync(registerFile, "utf8");
  const rows = [...source.matchAll(/(\w+):\s*\{\s*code:\s*"([^"]+)",\s*rev:\s*"([^"]+)",\s*date:\s*"([^"]+)"\s*\}/g)];
  return rows.map(([, key, code, rev, date]) => ({ key, code, rev, date }));
}

const official = new Map(
  fs
    .readdirSync(formsDir)
    .filter((name) => name.endsWith(".docx"))
    .map((name) => officialHeader(path.join(formsDir, name)))
    .filter((header) => header.code)
    .map((header) => [header.code, header])
);

test("the official forms are all readable", () => {
  assert.ok(official.size >= 20, `read ${official.size} official form headers`);
});

for (const form of appRegister()) {
  test(`${form.code} (${form.key}) prints the official revision and date`, () => {
    const truth = official.get(form.code);
    assert.ok(truth, `${form.code} has no official file in docs/ojt-processes`);
    assert.equal(form.rev, truth.rev, `${form.code} revision`);
    assert.equal(form.date, truth.date, `${form.code} date`);
  });
}
