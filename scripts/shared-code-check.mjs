#!/usr/bin/env node
/**
 * openclaw-meshtastic and openclaw-meshcore keep copies of the same code. This
 * check compares the copies, so a fix in one plugin is not forgotten in the
 * other.
 *
 *   node scripts/shared-code-check.mjs PATH_TO_THE_OTHER_REPO
 *
 * Comments, formatting and the plugin names do not count. Exits with 1 when
 * the code differs. Code that has to differ on purpose is taken off the lists
 * below, in both repositories: this file is shared code too.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/** Whole files. PLUGIN stands for the plugin name. */
const FILES = [
  "bundled-skills/PLUGIN-operate/station-map.py",
  "radio-tests/core/airtime-guard.ts",
  "radio-tests/core/auto-run.ts",
  "radio-tests/core/auto.test.ts",
  "radio-tests/core/auto.ts",
  "radio-tests/core/core.test.ts",
  "radio-tests/core/feed.test.ts",
  "radio-tests/core/feed.ts",
  "radio-tests/core/gateway-cli.ts",
  "radio-tests/core/gateway-health.ts",
  "radio-tests/core/log-tail.ts",
  "radio-tests/core/replay-ledger.ts",
  "radio-tests/core/report.ts",
  "radio-tests/core/runner.ts",
  "radio-tests/core/safety.ts",
  "radio-tests/core/util.ts",
  "radio-tests/install-auto.sh",
  "scripts/build.mjs",
  "scripts/privacy-guard.mjs",
  "scripts/sdk-deprecations.mjs",
  "scripts/shared-code-check.mjs",
  "src/channel-api.ts",
  "src/channel-runtime.ts",
  "src/channel-summary.test.ts",
  "src/channel-summary.ts",
  "src/credit.ts",
  "src/dashboard-method.ts",
  "src/echo-dedupe.ts",
  "src/features-doc.test.ts",
  "src/link-watchdog.ts",
  "src/mesh-text.ts",
  "src/radio-alerts.test.ts",
  "src/radio-alerts.ts",
  "src/runtime.ts",
  "src/session-route.ts",
  "src/shared-code-check.test.ts",
  "src/state-dir.ts",
  "src/station-history.test.ts",
  "src/station-history.ts",
  "src/tool-exposure.ts",
  "src/turn-budget.ts",
];

/** Single top-level declarations in files that differ otherwise. */
const DECLARATIONS = {
  "src/airtime-limits.ts": [
    "effectiveSendRateLimitConfig",
    "hasExplicitMaxSends",
  ],
  "src/dashboard-report.ts": [
    "ago",
    "escapeHtml",
    "svgBars",
    "svgNoise",
    "warningsSection",
    "writeDashboardReport",
  ],
  "src/durability.ts": [
    "DEDUPE_WINDOW_MS",
    "DEFAULT_DURABILITY_CONFIG",
    "FAIL_OPEN_DEFAULTS",
    "INCOMPLETE",
    "SCHEMA",
    "toEvent",
  ],
  "src/gateway.ts": [
    "acquireDurabilityStore",
    "releaseDurabilityStore",
  ],
  "src/group-alerts.ts": [
    "GroupAlertGate",
    "appendGroupAlert",
    "keywordMatcher",
    "matchKeywords",
    "normalizeForMatch",
    "oldestEntryTime",
    "pruneGroupAlertFeed",
    "removeGroupAlertFeeds",
    "resolveGroupAlertPolicy",
  ],
  "src/group-log.ts": [
    "ReactionLogGate",
    "appendGroupLogEntry",
    "clearGroupLogFile",
    "describeGroupLogFile",
    "listGroupLogPaths",
    "pruneGroupLogFile",
    "readGroupLogEntries",
    "readLines",
    "resolveGroupLogLimits",
  ],
  "src/log-commands.ts": [
    "parseLogClearArgs",
    "registerLogCommands",
    "statusText",
  ],
  "src/session-rate-limit.ts": [
    "sweepStaleBuckets",
  ],
};

const PLUGINS = ["meshtastic", "meshcore"];
const printer = ts.createPrinter({ removeComments: true });

function neutral(code) {
  return code.replace(/meshtastic|meshcore/g, "mesh").replace(/Meshtastic|Mesh[Cc]ore/g, "Mesh");
}

function read(root, name) {
  for (const plugin of PLUGINS) {
    const path = join(root, name.replace("PLUGIN", plugin));
    if (existsSync(path)) {
      return readFileSync(path, "utf8");
    }
  }
  return undefined;
}

function parse(name, text) {
  return ts.createSourceFile(name, text, ts.ScriptTarget.Latest);
}

function wholeFile(root, name) {
  const text = read(root, name);
  if (text === undefined || !/\.(ts|mjs)$/.test(name)) {
    return text === undefined ? undefined : neutral(text);
  }
  return neutral(printer.printFile(parse(name, text)));
}

/** Name to code of every named top-level declaration of a file. */
function declarations(root, name) {
  const found = new Map();
  const source = parse(name, read(root, name) ?? "");
  for (const statement of source.statements) {
    const named = ts.isVariableStatement(statement)
      ? statement.declarationList.declarations
      : [statement];
    const code = neutral(printer.printNode(ts.EmitHint.Unspecified, statement, source));
    for (const { name: id } of named) {
      if (id && ts.isIdentifier(id)) {
        found.set(neutral(id.text), code);
      }
    }
  }
  return found;
}

/** Descriptions of all shared code that differs between the two folders. */
export function findDrift(ownRoot, otherRoot) {
  const drift = [];
  const compare = (label, own, other) => {
    if (own === undefined || other === undefined) {
      drift.push(`${label}: missing in ${own === undefined ? "this" : "the other"} repository`);
    } else if (own !== other) {
      const ownLines = own.split("\n");
      const otherLines = other.split("\n");
      const at = ownLines.findIndex((line, index) => line !== otherLines[index]);
      const first = at === -1 ? ownLines.length : at;
      drift.push(
        `${label}: differs\n    here:  ${(ownLines[first] ?? "(end)").trim()}\n    there: ${(otherLines[first] ?? "(end)").trim()}`,
      );
    }
  };
  for (const name of FILES) {
    compare(name, wholeFile(ownRoot, name), wholeFile(otherRoot, name));
  }
  for (const [name, ids] of Object.entries(DECLARATIONS)) {
    const own = declarations(ownRoot, name);
    const other = declarations(otherRoot, name);
    for (const id of ids) {
      compare(`${name} ${id}`, own.get(id), other.get(id));
    }
  }
  return drift;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const other = process.argv[2];
  if (!other || !existsSync(join(other, "package.json"))) {
    console.error("usage: node scripts/shared-code-check.mjs PATH_TO_THE_OTHER_REPO");
    process.exit(2);
  }
  const drift = findDrift(resolve(dirname(fileURLToPath(import.meta.url)), ".."), resolve(other));
  if (drift.length > 0) {
    console.error(`Shared code differs from ${other}:\n${drift.map((line) => `- ${line}`).join("\n")}`);
    console.error("Port the change to the other repository, or take the code off the list in both.");
    process.exit(1);
  }
  console.log("Shared code is the same in both repositories.");
}
