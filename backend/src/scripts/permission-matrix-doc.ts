import fs from "node:fs";
import path from "node:path";
import { permissionMatrixMarkdown } from "../auth/permissions";

// Writes docs/launch/02-design/permission-matrix.md from src/auth/permissions.ts
// (Plan B Task 3), so the page cannot drift from the rules the server keeps.
//
//   npm run docs:permissions            write it
//   npm run docs:permissions -- --check fail if the file is not what the code says

const out = path.resolve(__dirname, "..", "..", "..", "docs", "launch", "02-design", "permission-matrix.md");
const text = permissionMatrixMarkdown();

if (process.argv.includes("--check")) {
  const current = fs.existsSync(out) ? fs.readFileSync(out, "utf8").replace(/\r\n/g, "\n") : "";
  if (current !== text) {
    console.error("docs/launch/02-design/permission-matrix.md does not match permissions.ts. Run `npm run docs:permissions` in backend and commit the result.");
    process.exit(1);
  }
  console.log("docs/launch/02-design/permission-matrix.md matches permissions.ts.");
} else {
  fs.writeFileSync(out, text);
  console.log("Wrote docs/launch/02-design/permission-matrix.md.");
}
