#!/usr/bin/env node
// Lists every deprecated OpenClaw SDK member the plugin uses (production code
// and tests), against whichever openclaw version is installed in node_modules.
// Exits 1 when a used member carries a fixed removal date, so CI fails well
// before the host release that removes it. Undated deprecations are reported
// but do not fail the run.
//
// Usage: node scripts/sdk-deprecations.mjs [--json]
import path from "node:path";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const root = process.cwd();
const require = createRequire(path.join(root, "package.json"));
const ts = require("typescript");

const hostVersion = JSON.parse(
  readFileSync(path.join(root, "node_modules/openclaw/package.json"), "utf8"),
).version;

const configPath = ts.findConfigFile(root, ts.sys.fileExists, "tsconfig.json");
const config = ts.readConfigFile(configPath, ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(configPath));
// tsconfig excludes tests; scan them too, because a removed export breaks a
// test import just like a production one.
const files = [
  ...new Set([
    ...parsed.fileNames,
    ...ts.sys.readDirectory(path.join(root, "src"), [".ts"], ["**/node_modules/**"]),
  ]),
].filter((f) => !f.includes("node_modules"));

const service = ts.createLanguageService({
  getScriptFileNames: () => files,
  getScriptVersion: () => "1",
  getScriptSnapshot: (f) =>
    ts.sys.fileExists(f) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(f)) : undefined,
  getCurrentDirectory: () => root,
  getCompilationSettings: () => parsed.options,
  getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
  fileExists: ts.sys.fileExists,
  readFile: ts.sys.readFile,
  readDirectory: ts.sys.readDirectory,
  directoryExists: ts.sys.directoryExists,
  getDirectories: ts.sys.getDirectories,
});

// A deprecation counts as dated when its note names a calendar date or a
// fixed removal release, for example "Final compatibility day: 2026-12-31",
// "Supported through 2026-12-31" or "Removal in the first January 2027
// stable release".
const DATED = /\b\d{4}-\d{2}-\d{2}\b|removal (?:ships )?in the first/i;

const findings = new Map();
for (const file of files) {
  for (const diag of service.getSuggestionDiagnostics(file)) {
    if (!diag.reportsDeprecated || !diag.file) continue;
    const info = service.getQuickInfoAtPosition(file, diag.start);
    const definedInHost = (service.getDefinitionAtPosition(file, diag.start) ?? []).some((d) =>
      d.fileName.includes(`${path.sep}node_modules${path.sep}openclaw${path.sep}`),
    );
    if (!definedInHost) continue;
    const note = (info?.tags ?? [])
      .filter((t) => t.name === "deprecated")
      .map((t) => ts.displayPartsToString(t.text))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    const name = diag.file.text.substr(diag.start, diag.length);
    const { line } = diag.file.getLineAndCharacterOfPosition(diag.start);
    const where = `${path.relative(root, file)}:${line + 1}`;
    const dated = DATED.test(note);
    const key = `${where} ${name}`;
    if (!findings.has(key)) findings.set(key, { where, name, dated, note });
  }
}

const list = [...findings.values()].sort((a, b) => a.where.localeCompare(b.where));
if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ host: hostVersion, findings: list }, null, 2));
} else {
  console.log(`OpenClaw host ${hostVersion}: ${list.length} deprecated SDK use(s)`);
  for (const f of list) {
    console.log(`${f.dated ? "DATED  " : "undated"} ${f.where} ${f.name}${f.note ? ` :: ${f.note}` : ""}`);
  }
}
process.exit(list.some((f) => f.dated) ? 1 : 0);
