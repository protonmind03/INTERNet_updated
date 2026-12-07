// Reading Word files in tests (no database or API needed).
const fs = require("node:fs");
const { unzipSync, strFromU8 } = require("fflate");

/** Code, revision ("Rev. 1", "Rev. 02") and date ("14-Oct-2024") from a form's page headers. */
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

const MONTHS = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };
/** "14-Oct-2024" -> "2024-10-14". */
const isoDate = (date) => {
  const [day, month, year] = date.split("-");
  return `${year}-${MONTHS[month]}-${day}`;
};

const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** The text of each w:t element of word/document.xml, in order. */
function documentTexts(bytes) {
  const xml = strFromU8(unzipSync(bytes, { filter: (f) => f.name === "word/document.xml" })["word/document.xml"]);
  return [...xml.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)].map((m) => decode(m[1]));
}

module.exports = { officialHeader, isoDate, documentTexts };
