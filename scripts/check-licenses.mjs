#!/usr/bin/env node
// Checks the licences of every runtime dependency recorded in npm-shrinkwrap.json.
//
// Runtime means every lockfile entry that is not marked dev-only, so optional and
// peer-optional packages that npm installs for users are checked too. A licence
// passes when it is on ALLOWED, or when the package is listed in EXCEPTIONS with
// exactly that licence string. Anything else (a new licence, a changed licence,
// or a missing licence field) fails, so a licence change never lands unnoticed.
//
// Usage: node scripts/check-licenses.mjs [--json]

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Permissive licences accepted for runtime dependencies of an MIT plugin.
const ALLOWED = new Set([
  "MIT",
  "ISC",
  "0BSD",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "BlueOak-1.0.0",
]);

// Reviewed exceptions: package name -> the exact licence string the lockfile
// records. Keep this list short and explain each entry in the README.
const EXCEPTIONS = {
};

/** Splits a simple SPDX expression and decides whether it is acceptable. */
function spdxAllowed(expr) {
  const cleaned = expr.replace(/[()]/g, " ").trim();
  if (/\sOR\s/.test(cleaned)) {
    return cleaned.split(/\s+OR\s+/).some((part) => spdxAllowed(part));
  }
  return cleaned
    .split(/\s+AND\s+/)
    .map((part) => part.trim())
    .every((id) => ALLOWED.has(id));
}

const lock = JSON.parse(readFileSync(join(ROOT, "npm-shrinkwrap.json"), "utf8"));
const rows = [];
for (const [path, entry] of Object.entries(lock.packages ?? {})) {
  if (path === "" || entry.dev === true || entry.link === true) continue;
  const name = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
  const license = typeof entry.license === "string" ? entry.license : undefined;
  let status;
  if (license === undefined) status = "missing";
  else if (Object.hasOwn(EXCEPTIONS, name)) status = EXCEPTIONS[name] === license ? "exception" : "changed";
  else status = spdxAllowed(license) ? "ok" : "not-allowed";
  rows.push({ name, version: entry.version, license: license ?? "(none)", status });
}

const failures = rows.filter((r) => r.status === "missing" || r.status === "changed" || r.status === "not-allowed");
const stale = Object.keys(EXCEPTIONS).filter((name) => !rows.some((r) => r.name === name));

if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ rows, failures, staleExceptions: stale }, null, 2));
} else {
  const counts = {};
  for (const r of rows) counts[r.license] = (counts[r.license] ?? 0) + 1;
  console.log(`Runtime dependencies: ${rows.length}`);
  for (const [license, n] of Object.entries(counts).sort()) console.log(`  ${license}: ${n}`);
  for (const r of rows.filter((x) => x.status === "exception")) {
    console.log(`exception ${r.name}@${r.version} ${r.license}`);
  }
  for (const name of stale) console.log(`note: exception for ${name} is no longer needed`);
  for (const r of failures) {
    const why = {
      missing: "has no licence field",
      changed: `licence changed from the reviewed ${EXCEPTIONS[r.name]}`,
      "not-allowed": "licence is not on the allowed list",
    }[r.status];
    console.log(`FAIL ${r.name}@${r.version} ${r.license}: ${why}`);
  }
}
process.exit(failures.length > 0 ? 1 : 0);
