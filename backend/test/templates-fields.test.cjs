// Template fields, fill and the change report (Plan A, Task 3; design A §5 steps 6-7).
// parseFields (templates/fields.ts), diffVersions (templates/diff.ts) and the shared
// forms-core (fillTemplate, SOURCES), which the PWA also bundles. No database needed.
const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { unzipSync, strFromU8 } = require("fflate");

require("tsx/cjs");
const { parseFields } = require("../src/templates/fields");
const { diffVersions, describeDiff } = require("../src/templates/diff");
const { fillTemplate } = require("../src/forms-core/fill");
const { SOURCES, sourceOf } = require("../src/forms-core/sources");
const { inspectDocx } = require("../src/templates/guard");
const { formDocx, p, table, BASE } = require("./fixtures/templates/build-field-fixtures.cjs");

const seedDir = path.join(__dirname, "..", "seed-templates");
const manifest = JSON.parse(fs.readFileSync(path.join(seedDir, "MANIFEST.json"), "utf8"));
const seedFile = (code) => new Uint8Array(fs.readFileSync(path.join(seedDir, `${code}.docx`)));
const WITH_PLACEHOLDERS = ["01", "02", "03", "06", "13", "15", "17", "18", "19", "20"].map((n) => `FM-AA-INT-${n}`);

/** The visible text of word/document.xml (w:t only), runs joined. */
const bodyText = (bytes) => {
  const xml = strFromU8(unzipSync(bytes, { filter: (f) => f.name === "word/document.xml" })["word/document.xml"]);
  return [...xml.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]).join("");
};
const field = (schema, name) => schema.find((f) => f.name === name);
const version = (body, header) => {
  const bytes = formDocx({ body, header });
  return { bytes, schema: parseFields(bytes) };
};

describe("parseFields", () => {
  it("lists each placeholder once, in document order, with a label, type and source", () => {
    const schema = parseFields(formDocx());
    assert.deepEqual(
      schema.map((f) => f.name),
      ["campus.name", "student.fullname", "company.name", "company.address", "input.date"]
    );
    assert.deepEqual(field(schema, "student.fullname"), {
      name: "student.fullname",
      label: "Name of Trainee",
      type: "text",
      required: true,
      source: "student.fullname",
      unknownSource: false,
      unsupportedTag: false,
    });
    assert.equal(field(schema, "company.name").label, "Company", "the cell to its left");
    assert.equal(field(schema, "input.date").source, "input", "typed by the person filling the form");
    assert.equal(field(schema, "input.date").type, "date");
  });

  it("flags a source outside SOURCES, and a loop field outside its loop", () => {
    const schema = parseFields(formDocx({ body: [p("{{foo.bar}}"), p("{{date}}"), p("{{student.name}}")] }));
    assert.equal(field(schema, "foo.bar").unknownSource, true);
    assert.equal(field(schema, "date").unknownSource, true);
    assert.equal(field(schema, "student.name").unknownSource, false);
  });

  it("reads loops ({{#days}}...{{/days}}) and numbered weeks ({{weeks.0.tasks}})", () => {
    const schema = parseFields(
      formDocx({
        body: [
          table([["Date", "Hours"], ["{{#days}}{{date}}", "{{hours}}{{/days}}"]]),
          p("Week 1 tasks: ", "{{weeks.0.tasks}}"),
          p("Total: ", "{{deployment.hours_rendered}}"),
        ],
      })
    );
    assert.deepEqual(field(schema, "days"), { name: "days", label: "Days", type: "loop", required: true, source: "days[]", unknownSource: false, unsupportedTag: false });
    assert.equal(field(schema, "days[].date").source, "days[].date");
    assert.equal(field(schema, "days[].date").type, "date");
    assert.equal(field(schema, "days[].hours").type, "number");
    assert.equal(field(schema, "days[].hours").unknownSource, false);
    assert.equal(field(schema, "weeks.0.tasks").source, "weeks[].tasks");
    assert.equal(field(schema, "weeks.0.tasks").unknownSource, false);
    assert.equal(field(schema, "deployment.hours_rendered").type, "number");
  });

  it("decodes &amp; in labels and refuses a file the upload guard refuses", () => {
    const schema = parseFields(formDocx({ body: [p("Terms & Conditions: ", "{{input.agree}}")] }));
    assert.equal(field(schema, "input.agree").label, "Terms & Conditions");
    assert.throws(() => parseFields(new Uint8Array([1, 2, 3, 4])), /template guard/i);
  });

  it("flags raw-XML ({{@...}}), delimiter changes and other tags it does not fill", () => {
    const schema = parseFields(formDocx({ body: [p("{{@input.x}}"), p("{{=[[ ]]=}}"), p("{{student.name}}"), p("{{student.name | upper}}")] }));
    assert.equal(field(schema, "@input.x").unsupportedTag, true);
    assert.equal(field(schema, "@input.x").unknownSource, true);
    assert.equal(field(schema, "=[[ ]]=").unsupportedTag, true);
    assert.equal(field(schema, "student.name").unsupportedTag, false);
    assert.equal(field(schema, "student.name | upper").unsupportedTag, true);
  });

  it("an inverted section ({{^days}}) is not a loop: names inside it are not loop fields", () => {
    const schema = parseFields(formDocx({ body: [p("{{^days}}No days yet {{date}}{{/days}}"), p("{{#days}}{{hours}}{{/days}}")] }));
    assert.equal(field(schema, "date").unknownSource, true, "{{date}} under {{^days}} has no day to read");
    assert.equal(field(schema, "days[].hours").unknownSource, false, "the inverted section closed cleanly");
  });

  it("a value that keeps the form's blank line is one plain field, not a loop", () => {
    const kept = (tag, line) => `{{#${tag}}}{{${tag}}}{{/${tag}}}{{^${tag}}}${line}{{/${tag}}}`;
    const schema = parseFields(
      formDocx({ body: [p(`I, ${kept("student.name", "_______")}, of legal age`), p(`${kept("input.terminated_absences", "_____")} too much absences`), p("Course: {{^student.course}}{{/student.course}}{{student.course}}")] })
    );
    assert.deepEqual(schema.map((f) => [f.name, f.type]), [["student.name", "text"], ["input.terminated_absences", "checkbox"], ["student.course", "text"]]);
    assert.equal(field(schema, "student.name").label, "of legal age", "as for a plain {{student.name}}");
    assert.equal(field(schema, "input.terminated_absences").label, "too much absences");
    const text = (data) => bodyText(fillTemplate(formDocx({ body: [p(`I, ${kept("student.name", "_______")}.`)] }), data));
    assert.equal(text({ student: { name: "Ana" } }), "I, Ana.");
    assert.equal(text({ student: { name: "" } }), "I, _______.", "an empty value prints the blank line");
    assert.equal(text({}), "I, _______.");
    // A date's blank is month-day and year (FM-AA-INT-15: "From ______________, _______ to ...").
    const dated = parseFields(formDocx({ body: [p(`From ${kept("deployment.start_date", "______________, _______")} to the end`)] }));
    assert.deepEqual(dated.map((f) => [f.name, f.type]), [["deployment.start_date", "date"]]);
    const from = (data) => bodyText(fillTemplate(formDocx({ body: [p(`From ${kept("deployment.start_date", "______________, _______")}.`)] }), data));
    assert.equal(from({}), "From ______________, _______.");
    assert.equal(from({ deployment: { start_date: "January 5, 2027" } }), "From January 5, 2027.");
  });

  it("the repaired templates (docs/forms/v1.1) have the same fields as version 1.0", () => {
    const dir = path.join(__dirname, "..", "..", "docs", "forms", "v1.1");
    const key = (schema) => schema.map((f) => `${f.name}:${f.type}:${f.required}`);
    for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".docx"))) {
      const repaired = new Uint8Array(fs.readFileSync(path.join(dir, name)));
      assert.equal(inspectDocx(repaired).ok, true, `${name} passes the upload guard`);
      assert.deepEqual(key(parseFields(repaired)), key(parseFields(seedFile(name.replace(".docx", "")))), name);
    }
  });

  it("refuses a file with a DOCTYPE (entities are never expanded)", () => {
    assert.throws(() => parseFields(formDocx({ doctype: true })), /template guard: dtd/i);
  });

  it("SOURCES admits every placeholder of the 10 official forms that carry them", () => {
    assert.deepEqual(
      [...SOURCES].sort(),
      ["campus", "company", "days", "department", "deployment", "input", "student", "supervisor", "term", "weeks"]
    );
    for (const entry of manifest) {
      const schema = parseFields(seedFile(entry.code));
      if (WITH_PLACEHOLDERS.includes(entry.code)) assert.ok(schema.length > 0, `${entry.code} has fields`);
      else assert.deepEqual(schema, [], `${entry.code} has no placeholders`);
      for (const f of schema) {
        assert.equal(f.unknownSource, false, `${entry.code}: ${f.name} (${f.source})`);
        assert.equal(f.unsupportedTag, false, `${entry.code}: ${f.name}`);
      }
    }
    const fm19 = parseFields(seedFile("FM-AA-INT-19"));
    for (let week = 0; week < 5; week++) assert.equal(field(fm19, `weeks.${week}.learned`).source, "weeks[].learned");
    const fm17 = parseFields(seedFile("FM-AA-INT-17"));
    assert.equal(field(fm17, "days").type, "loop");
    assert.ok(field(fm17, "days[].day"));
    assert.ok(field(parseFields(seedFile("FM-AA-INT-15")), "campus.ced_name"));
  });

  it("sourceOf names the source of a tag", () => {
    assert.deepEqual(sourceOf("input.res_cert_no", []), { source: "input", known: true });
    assert.deepEqual(sourceOf("student.year_course", []), { source: "student.year_course", known: true });
    assert.deepEqual(sourceOf("weeks.3.dates", []), { source: "weeks[].dates", known: true });
    assert.deepEqual(sourceOf("hours", ["days"]), { source: "days[].hours", known: true });
    assert.deepEqual(sourceOf("student", []), { source: "student", known: false });
    assert.equal(sourceOf("student.name | upper", []).known, false);
  });
});

describe("diffVersions", () => {
  const prev = version(BASE);

  it("a field added", () => {
    const report = diffVersions(prev, version([...BASE, p("Course: ", "{{student.course}}")]));
    assert.deepEqual(report.fieldsAdded, ["student.course"]);
    assert.deepEqual(report.fieldsRemoved, []);
    assert.deepEqual(report.fieldsRenamed, []);
    assert.equal(report.paragraphsChanged, 1);
    assert.equal(report.tablesChanged, 0);
    assert.deepEqual(report.header, { codeChanged: false, revisionChanged: false, dateChanged: false });
  });

  it("a field removed", () => {
    const next = [BASE[0], BASE[1], table([["Company", "{{company.name}}"]]), BASE[3]];
    const report = diffVersions(prev, version(next));
    assert.deepEqual(report.fieldsRemoved, ["company.address"]);
    assert.deepEqual(report.fieldsAdded, []);
    assert.equal(report.tablesChanged, 1);
    assert.equal(report.paragraphsChanged, 0);
  });

  it("{{student.fullname}} renamed {{student.name}}", () => {
    const next = BASE.map((b) => (b === BASE[1] ? p("Name of Trainee: ", "{{student.name}}") : b));
    const report = diffVersions(prev, version(next));
    assert.deepEqual(report.fieldsRenamed, [{ from: "student.fullname", to: "student.name", confidence: "high" }]);
    assert.deepEqual(report.fieldsAdded, []);
    assert.deepEqual(report.fieldsRemoved, []);
    assert.equal(report.paragraphsChanged, 0, "a renamed field is not a wording change");
  });

  it("a rename at the same position within 3 edits, with a new label", () => {
    const next = [BASE[0], p("Trainee: ", "{{student.fullnam}}"), BASE[2], BASE[3]];
    const report = diffVersions(prev, version(next));
    assert.deepEqual(report.fieldsRenamed, [{ from: "student.fullname", to: "student.fullnam", confidence: "medium" }]);
    assert.equal(report.paragraphsChanged, 1);
  });

  it("never pairs fields that differ only by a number (weeks.1 / weeks.2, aligned_1 / aligned_2)", () => {
    const before = version([p("Week tasks: ", "{{weeks.1.tasks}}"), p("Rating: ", "{{input.aligned_1}}")]);
    const after = version([p("Week tasks: ", "{{weeks.2.tasks}}"), p("Rating: ", "{{input.aligned_2}}")]);
    const report = diffVersions(before, after);
    assert.deepEqual(report.fieldsRenamed, []);
    assert.deepEqual(report.fieldsRemoved, ["weeks.1.tasks", "input.aligned_1"]);
    assert.deepEqual(report.fieldsAdded, ["weeks.2.tasks", "input.aligned_2"]);
  });

  it("a shared label is no evidence of a rename", () => {
    // Both fields print "Signature"; one is replaced by an unrelated field under the same caption.
    const before = version([p("Signature: ", "{{supervisor.name}}"), p("Signature: ", "{{input.company_representative}}")]);
    const after = version([p("Signature: ", "{{supervisor.name}}"), p("Signature: ", "{{campus.ced_name}}")]);
    const report = diffVersions(before, after);
    assert.deepEqual(report.fieldsRenamed, []);
    assert.deepEqual(report.fieldsRemoved, ["input.company_representative"]);
    assert.deepEqual(report.fieldsAdded, ["campus.ced_name"]);
  });

  it("the same unique label at another position is no rename either", () => {
    const before = version([p("Name: ", "{{student.fullname}}"), p("Course: ", "{{student.course}}"), p("Major: ", "{{student.major}}")]);
    const after = version([p("Course: ", "{{student.course}}"), p("Major: ", "{{student.major}}"), p("Name: ", "{{student.name}}")]);
    const report = diffVersions(before, after);
    assert.deepEqual(report.fieldsRenamed, []);
  });

  it("header revision 1 -> 2", () => {
    const report = diffVersions(prev, version(BASE, { rev: "02" }));
    assert.deepEqual(report.header, { codeChanged: false, revisionChanged: true, dateChanged: false });
    assert.deepEqual([report.fieldsAdded, report.fieldsRemoved, report.fieldsRenamed], [[], [], []]);
    assert.equal(report.paragraphsChanged + report.tablesChanged, 0);
    assert.ok(describeDiff(report).some((line) => /revision/i.test(line)));
  });

  it("reads other ways of writing the header: Revision No.: 2, full month names", () => {
    const a = version(BASE, { rev: "1", date: "14-Oct-2024" });
    const longForm = version(BASE, { revText: "Revision No.: 1", date: "14 October 2024" });
    assert.deepEqual(diffVersions(a, longForm).header, { codeChanged: false, revisionChanged: false, dateChanged: false }, "the same facts, written longer");
    const next = version(BASE, { revText: "Revision No.: 2", date: "October 15, 2024" });
    const report = diffVersions(a, next);
    assert.deepEqual(report.header, { codeChanged: false, revisionChanged: true, dateChanged: true });
    assert.deepEqual(report.headerAfter, { code: "FM-AA-INT-99", revision: "2", date: "2024-10-15" });
  });

  it("reads the page header of all 24 official forms as MANIFEST records it", () => {
    for (const entry of manifest) {
      const bytes = seedFile(entry.code);
      const { headerAfter } = diffVersions({ bytes, schema: [] }, { bytes, schema: [] });
      assert.deepEqual(
        headerAfter,
        { code: entry.code, revision: String(Number(entry.psu_revision.replace(/^Rev\. /, ""))), date: entry.psu_revision_date },
        entry.code
      );
    }
  });

  it("the same file twice: nothing changed", () => {
    const report = diffVersions(prev, prev);
    assert.equal(report.paragraphsChanged + report.tablesChanged, 0);
    assert.deepEqual(describeDiff(report), ["No changes to fields, wording, tables or the page header."]);
  });
});

describe("fillTemplate (forms-core)", () => {
  it("puts the trainee's name into FM-17 and fills one table row per day", () => {
    const filled = fillTemplate(seedFile("FM-AA-INT-17"), {
      student: { name: "Juan Dela Cruz" },
      days: [
        { date: "2026-12-01", day: "Tuesday", hours: 8 },
        { date: "2026-12-02", day: "Wednesday", hours: 7.5 },
      ],
    });
    assert.ok(filled instanceof Uint8Array);
    assert.equal(inspectDocx(filled).ok, true, "the filled file is still a clean .docx");
    const text = bodyText(filled);
    assert.match(text, /Juan Dela Cruz/);
    assert.match(text, /2026-12-01Tuesday8/);
    assert.match(text, /2026-12-02Wednesday7\.5/);
    assert.doesNotMatch(text, /\{\{|\}\}|undefined|null/, "missing values are blank");
  });

  it("fills numbered weeks (FM-19) and leaves no placeholder behind", () => {
    const text = bodyText(fillTemplate(seedFile("FM-AA-INT-19"), { weeks: [{ tasks: "Filed the week's reports" }, {}, {}, {}, { learned: "Records" }] }));
    assert.match(text, /Filed the week&apos;s reports|Filed the week's reports/);
    assert.match(text, /Records/);
    assert.doesNotMatch(text, /\{\{|\}\}/);
  });

  it("refuses a template with raw-XML or other module tags, before filling anything", () => {
    for (const tag of ["{{@input.x}}", "{{=[[ ]]=}}[[@input.x]]"]) {
      assert.throws(
        () => fillTemplate(formDocx({ body: [p("Name: {{student.name}}"), p(tag)] }), { student: { name: "Ana" }, input: { x: "<w:p/>" } }),
        (error) => error.name === "UnsupportedTagError" && /@?input\.x/.test(error.message),
        tag
      );
    }
  });

  it("reads only the data's own properties", () => {
    const text = bodyText(fillTemplate(formDocx({ body: [p("{{student.constructor}}|{{student.__proto__}}|{{student.name}}")] }), { student: { name: "Ana" } }));
    assert.equal(text, "||Ana");
  });

  it("runs in the browser too: no Node-only modules", () => {
    const dir = path.join(__dirname, "..", "src", "forms-core");
    for (const name of fs.readdirSync(dir)) {
      const source = fs.readFileSync(path.join(dir, name), "utf8");
      assert.doesNotMatch(source, /from ["']node:|require\(|\bBuffer\b|\bprocess\./, name);
      assert.doesNotMatch(source, /from ["']\.\.\//, `${name} imports nothing outside forms-core`);
    }
  });
});
