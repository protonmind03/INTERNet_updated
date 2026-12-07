// Small Word forms for the placeholder parser and the change report (Plan A, Task 3),
// built in memory. Each has a page header with a form code, revision and date, like
// the official forms, and a body of paragraphs and tables given as plain text.
//
//   formDocx({ body, header, doctype })   body: an array of p("text") and table([["a", "b"], ...]);
//                                header: { code, rev | revText, date }; doctype: add a DOCTYPE with an entity
//   p(text), table(rows)         the body's pieces
//   BASE                         the body the change-report pairs start from
const { zipSync, strToU8 } = require("fflate");

const MAIN = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
const HEADER = "application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml";
const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** One paragraph; text may hold placeholders. Several strings make several runs. */
const p = (...runs) =>
  ({ xml: `<w:p>${runs.map((t) => `<w:r><w:t xml:space="preserve">${esc(t)}</w:t></w:r>`).join("")}</w:p>` });

/** A table; each cell is a string (one paragraph). */
const table = (rows) => ({
  xml: `<w:tbl>${rows.map((row) => `<w:tr>${row.map((cell) => `<w:tc>${p(cell).xml}</w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`,
});

function formDocx({ body, header = {}, doctype = false } = {}) {
  const { code = "FM-AA-INT-99", rev = "01", date = "14-Oct-2024" } = header;
  const revText = header.revText ?? `Rev. ${rev}`;
  const headerXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<w:hdr xmlns:w="${W}"><w:tbl><w:tr>` +
    `<w:tc><w:p><w:r><w:t>${code}</w:t></w:r></w:p></w:tc>` +
    `<w:tc><w:p><w:r><w:t xml:space="preserve">${revText}</w:t></w:r></w:p></w:tc>` +
    `<w:tc><w:p><w:r><w:t>${date}</w:t></w:r></w:p></w:tc>` +
    "</w:tr></w:tbl></w:hdr>";
  const parts = {
    "[Content_Types].xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      `<Override PartName="/word/document.xml" ContentType="${MAIN}"/>` +
      `<Override PartName="/word/header1.xml" ContentType="${HEADER}"/>` +
      "</Types>",
    "_rels/.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      `<Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/>` +
      "</Relationships>",
    "word/_rels/document.xml.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      `<Relationship Id="rId9" Type="${R}/header" Target="header1.xml"/>` +
      "</Relationships>",
    "word/header1.xml": headerXml,
    "word/document.xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      (doctype ? '<!DOCTYPE w:document [<!ENTITY who "Juan">]>' : "") +
      `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${(body ?? BASE).map((b) => b.xml).join("")}` +
      '<w:sectPr><w:headerReference w:type="default" r:id="rId9"/></w:sectPr></w:body></w:document>',
  };
  const files = {};
  for (const [name, value] of Object.entries(parts)) files[name] = strToU8(value);
  return zipSync(files);
}

const BASE = [
  p("PANGASINAN STATE UNIVERSITY ", "{{campus.name}}"),
  p("Name of Trainee: ", "{{student.fullname}}"),
  table([
    ["Company", "{{company.name}}"],
    ["Address", "{{company.address}}"],
  ]),
  p("Date: ", "{{input.date}}"),
];

module.exports = { formDocx, p, table, BASE };
