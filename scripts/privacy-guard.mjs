#!/usr/bin/env node
// Privacy guard: refuses private data in added lines, commit messages and
// pull request text. No dependencies, so it runs before `npm ci`.
//
// Two kinds of checks:
// 1. A private denylist (one term per line, matched case-insensitively as a
//    whole word) from the PRIVACY_DENYLIST
//    environment variable (a GitHub Actions secret in CI) or, locally, from
//    the file in PRIVACY_DENYLIST_FILE or ~/.config/openclaw-privacy/denylist.txt.
//    The list is never stored in the repository.
// 2. Generic checks that need no private list: real-looking phone numbers,
//    IPv4 addresses outside the documentation ranges, precise coordinates
//    other than the example values, personal home paths and email addresses.
//
// Findings name the file, line and rule, never the matched text, because CI
// logs of a public repository are public too.
//
// A line that must contain such a value on purpose can carry the marker
// "privacy-guard: allow". Use it rarely.
//
// Modes:
//   node scripts/privacy-guard.mjs --ci                 GitHub Actions (pull_request or push)
//   node scripts/privacy-guard.mjs --staged             pre-commit hook
//   node scripts/privacy-guard.mjs --message <file>     commit-msg hook
//   node scripts/privacy-guard.mjs --range <a>..<b>     any commit range

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ALLOW_MARKER = "privacy-guard: allow";

// Files whose own job is to hold detection fixtures.
const IGNORED_PATHS = new Set(["src/privacy-guard.test.ts"]);

// Files that are generated or carry upstream data, not prose or fixtures.
const IGNORED_SUFFIXES = ["package-lock.json", "npm-shrinkwrap.json", ".png", ".jpg", ".ico"];

// Example values that may appear in docs and tests.
const EXAMPLE_IPS = new Set(["127.0.0.1", "0.0.0.0", "255.255.255.255", "255.255.255.0", "192.168.1.10", "192.168.1.20"]);
const EXAMPLE_COORDINATES = [
  51.500729, -0.124625, 51.50073, -0.12463, 51.4779, -0.0015, 51.4779, 51.5, -0.1, 51, -1, 50, -2,
  48.8589, 48.858905, 2.2945, 48.2082, 16.3738, -33.8688, -151.2093, 40, -8,
];

/** Split a denylist text into normalized terms. Lines starting with # are comments. */
export function parseDenylist(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 3 && !l.startsWith("#"));
}

const WORD_CHAR = /[\p{L}\p{N}]/u;

/**
 * True when `term` occurs in `text` as a whole word: the characters next to
 * the match are not letters or digits. So a surname term does not hit a
 * longer login that starts with it, but still hits "Name," or "name.domain".
 * Both arguments are already lower case.
 */
export function containsWord(text, term) {
  if (!term) return false;
  for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + 1)) {
    const before = i > 0 ? text[i - 1] : "";
    const after = text[i + term.length] ?? "";
    const startOk = !WORD_CHAR.test(term[0]) || !before || !WORD_CHAR.test(before);
    const endOk = !WORD_CHAR.test(term[term.length - 1]) || !after || !WORD_CHAR.test(after);
    if (startOk && endOk) return true;
  }
  return false;
}

function digitsOnly(s) {
  return s.replace(/\D/g, "");
}

function isExamplePhone(raw) {
  const d = digitsOnly(raw);
  // Fictional North American numbers: 555-0100 to 555-0199, with or without
  // a 555 area code, for example +1 555 0123 or +15555550123.
  return /^1?(\d{3})?55501\d\d$/.test(d) || /^0+$/.test(d.slice(-6));
}

function isDocumentationIp(ip) {
  return (
    ip.startsWith("192.0.2.") ||
    ip.startsWith("198.51.100.") ||
    ip.startsWith("203.0.113.") ||
    ip.startsWith("127.") ||
    EXAMPLE_IPS.has(ip)
  );
}

function isExampleCoordinate(value) {
  return EXAMPLE_COORDINATES.some((c) => Math.abs(c - value) < 1e-4);
}

/**
 * Check one line of text. Returns a list of rule names; empty when clean.
 * @param {string} line
 * @param {string[]} denylist
 */
export function checkLine(line, denylist = []) {
  if (line.includes(ALLOW_MARKER)) return [];
  const rules = [];
  const lower = line.toLowerCase();
  const lineDigits = digitsOnly(line);

  denylist.forEach((term, i) => {
    const t = term.toLowerCase();
    const termDigits = digitsOnly(term);
    const hit =
      containsWord(lower, t) ||
      // A phone number or id written with other spacing or separators.
      (termDigits.length >= 7 && termDigits.length === t.replace(/[\s+()./-]/g, "").length && lineDigits.includes(termDigits));
    if (hit) rules.push(`denylist entry ${i + 1}`);
  });

  // Phone numbers: international format, or behind a messenger prefix.
  for (const m of line.matchAll(/(?:\+|\b(?:whatsapp|signal|tel|sms):\+?)\d[\d ()-]{6,}\d/gi)) {
    const d = digitsOnly(m[0]);
    if (d.length >= 8 && d.length <= 15 && !isExamplePhone(m[0])) {
      rules.push("phone number (use +1 555 01xx)");
      break;
    }
  }

  // IPv4 addresses outside the documentation ranges.
  for (const m of line.matchAll(/(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.]*\d)/g)) {
    const octets = m.slice(1, 5).map(Number);
    if (octets.some((o) => o > 255)) continue;
    const ip = octets.join(".");
    if (!isDocumentationIp(ip)) {
      rules.push("IPv4 address (use 192.0.2.x, RFC 5737)");
      break;
    }
  }

  // Coordinates: decimal degrees with 3 or more decimals next to a position
  // word, or Meshtastic fixed-point latitudeI / longitudeI values.
  if (/\b(?:lat|lon|lng|latitude|longitude|coords?|coordinates?|position|adv(?:ert)?(?:Lat|Lon))\b/i.test(line)) {
    for (const m of line.matchAll(/(?<![\w.])(-?\d{1,3}\.\d{3,})(?![\d.])/g)) {
      const v = Number(m[1]);
      if (Math.abs(v) <= 180 && !isExampleCoordinate(v)) {
        rules.push("precise coordinate (use the example coordinates)");
        break;
      }
    }
  }
  for (const m of line.matchAll(/\b(latitude|longitude)(?:I|_i)\b["']?\s*[:=]\s*(-?\d{7,10})\b/g)) {
    const v = Number(m[2]) / 1e7;
    const limit = m[1] === "latitude" ? 90 : 180;
    if (Math.abs(v) <= limit && !isExampleCoordinate(v)) {
      rules.push("precise fixed-point coordinate (use the example coordinates)");
      break;
    }
  }

  // Personal home directories.
  const home = /(?:\/Users\/|\/home\/|C:\\Users\\)([A-Za-z0-9._-]+)/g;
  for (const m of line.matchAll(home)) {
    if (!/^(you|me|user|username|example|runner|USER|USERNAME|name|alice|bob|node|claude|Shared)$/.test(m[1])) {
      rules.push("home directory path (use ~ or /Users/you)");
      break;
    }
  }

  // Email addresses other than example or no-reply addresses.
  for (const m of line.matchAll(/\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}\b/g)) {
    const addr = m[0].toLowerCase();
    if (!/@(example\.(com|org|net)|users\.noreply\.github\.com)$/.test(addr) && !/^noreply@/.test(addr) && !/^git@github\.com$/.test(addr)) {
      rules.push("email address (use name@example.com)");
      break;
    }
  }

  return [...new Set(rules)];
}

/**
 * Check named texts. Each source is { label, text, firstLine? }.
 * Returns findings { label, line, rules }.
 */
export function checkTexts(sources, denylist = []) {
  const findings = [];
  for (const src of sources) {
    String(src.text ?? "")
      .split(/\r?\n/)
      .forEach((line, i) => {
        const rules = checkLine(line, denylist);
        if (rules.length) findings.push({ label: src.label, line: (src.firstLine ?? 1) + i, rules });
      });
  }
  return findings;
}

/** Parse `git diff -U0` output into added lines per file. */
export function addedLinesFromDiff(diff) {
  const out = [];
  let file = null;
  let lineNo = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line.startsWith("+++ b/") ? line.slice(6) : null;
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      lineNo = Number(hunk[1]);
      continue;
    }
    if (file && line.startsWith("+")) {
      out.push({ file, line: lineNo, text: line.slice(1) });
      lineNo += 1;
    }
  }
  return out;
}

function skipFile(file) {
  return IGNORED_PATHS.has(file) || IGNORED_SUFFIXES.some((s) => file.endsWith(s));
}

export function checkDiff(diff, denylist = []) {
  const findings = [];
  for (const { file, line, text } of addedLinesFromDiff(diff)) {
    if (skipFile(file)) continue;
    const rules = checkLine(text, denylist);
    if (rules.length) findings.push({ label: file, line, rules });
  }
  return findings;
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

function loadDenylist() {
  if (process.env.PRIVACY_DENYLIST) return parseDenylist(process.env.PRIVACY_DENYLIST);
  const file = process.env.PRIVACY_DENYLIST_FILE || join(homedir(), ".config", "openclaw-privacy", "denylist.txt");
  return existsSync(file) ? parseDenylist(readFileSync(file, "utf8")) : [];
}

function report(findings, denylistSize, ci) {
  if (denylistSize === 0) {
    const msg = "privacy-guard: no private denylist found, only the generic checks ran.";
    console.log(ci ? `::warning::${msg}` : msg);
  }
  if (!findings.length) {
    console.log("privacy-guard: no findings.");
    return 0;
  }
  for (const f of findings) {
    const text = `${f.label}:${f.line}: ${f.rules.join("; ")}`;
    const isFile = !f.label.startsWith("pull request") && !f.label.startsWith("commit ");
    if (!ci) console.log(text);
    else console.log(isFile ? `::error file=${f.label},line=${f.line}::${f.rules.join("; ")}` : `::error::${text}`);
  }
  console.log(
    `privacy-guard: ${findings.length} finding(s). Replace the value with placeholder data (see CONTRIBUTING.md), ` +
      `or add "${ALLOW_MARKER}" to a line that must keep it.`,
  );
  return 1;
}

function commitMessageSources(range) {
  const shas = git(["rev-list", "--no-merges", range]).split("\n").filter(Boolean);
  return shas.map((sha) => ({ label: `commit ${sha.slice(0, 7)} message`, text: git(["log", "-1", "--format=%B", sha]) }));
}

const APPROVAL_LABEL = "privacy-approved";

async function githubGet(path) {
  const res = await fetch(`${process.env.GITHUB_API_URL || "https://api.github.com"}${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      "x-github-api-version": "2022-11-28",
    },
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status} for ${path}`);
  return res.json();
}

/**
 * Decide from a pull request's issue events whether the approval label is
 * currently on and was last applied by an approver. Events are oldest first.
 * Any later removal (for example by the workflow after a new push) clears it.
 */
export function approvalFromEvents(events, approvers, label = APPROVAL_LABEL) {
  let approved = false;
  for (const e of events) {
    if (e?.label?.name !== label) continue;
    if (e.event === "labeled") approved = approvers.includes(String(e.actor?.login ?? "").toLowerCase());
    if (e.event === "unlabeled") approved = false;
  }
  return approved;
}

async function prApproved(repo, number, approvers) {
  if (!process.env.GITHUB_TOKEN || !repo || !number || approvers.length === 0) return false;
  const events = [];
  for (let page = 1; page <= 20; page += 1) {
    const batch = await githubGet(`/repos/${repo}/issues/${number}/events?per_page=100&page=${page}`);
    events.push(...batch);
    if (batch.length < 100) break;
  }
  const issue = await githubGet(`/repos/${repo}/issues/${number}`);
  const labelOn = (issue.labels ?? []).some((l) => l?.name === APPROVAL_LABEL);
  return labelOn && approvalFromEvents(events, approvers);
}

async function runCi() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const event = eventPath && existsSync(eventPath) ? JSON.parse(readFileSync(eventPath, "utf8")) : {};
  const denylist = loadDenylist();
  const repo = process.env.GITHUB_REPOSITORY;
  const approvers = String(process.env.PRIVACY_APPROVERS ?? "")
    .split(/[\s,]+/)
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean);
  let range;
  const texts = [];
  if (event.pull_request) {
    const pr = event.pull_request;
    range = `${pr.base.sha}...${pr.head.sha}`;
    texts.push({ label: "pull request title", text: pr.title ?? "" });
    // The attribution header of PR bodies names the requester on purpose.
    const body = String(pr.body ?? "")
      .split(/\r?\n/)
      .map((l) => (/^_Requested by \*\*[^*]+\*\* · \[project thread\]/.test(l) ? "" : l))
      .join("\n");
    texts.push({ label: "pull request body", text: body });
    texts.push(...commitMessageSources(`${pr.base.sha}..${pr.head.sha}`));
  } else if (event.before && event.after && !/^0+$/.test(event.before)) {
    range = `${event.before}...${event.after}`;
    texts.push(...commitMessageSources(`${event.before}..${event.after}`));
  } else {
    range = "HEAD~1...HEAD";
  }
  const diff = git(["diff", "-U0", "--no-color", "--no-ext-diff", range]);
  const findings = [...checkDiff(diff, denylist), ...checkTexts(texts, denylist)];
  const code = report(findings, denylist.length, true);
  if (code === 0) return 0;

  // Findings can be approved by an approver with the privacy-approved label.
  // A new push removes the label (see the workflow), so an approval covers
  // only the commits it was given for.
  try {
    let approvedPr = null;
    if (event.pull_request) {
      if (event.action !== "synchronize" && (await prApproved(repo, event.pull_request.number, approvers))) {
        approvedPr = event.pull_request.number;
      }
    } else if (event.after) {
      // A push to main: accept the approval of the merged pull request that
      // the pushed commit belongs to.
      const prs = await githubGet(`/repos/${repo}/commits/${event.after}/pulls`);
      for (const pr of prs) {
        if (pr.merged_at && (await prApproved(repo, pr.number, approvers))) {
          approvedPr = pr.number;
          break;
        }
      }
    }
    if (approvedPr !== null) {
      console.log(`::notice::privacy-guard: findings approved by a maintainer on pull request #${approvedPr} (label ${APPROVAL_LABEL}).`);
      return 0;
    }
  } catch (err) {
    console.log(`::warning::privacy-guard: could not read the approval label: ${err instanceof Error ? err.message : String(err)}`);
  }
  console.log(`privacy-guard: a maintainer can approve these findings with the ${APPROVAL_LABEL} label (see CONTRIBUTING.md).`);
  return 1;
}

async function main(argv) {
  const denylist = () => loadDenylist();
  if (argv.includes("--ci")) return await runCi();
  if (argv.includes("--staged")) {
    const list = denylist();
    const diff = git(["diff", "--cached", "-U0", "--no-color", "--no-ext-diff"]);
    return report(checkDiff(diff, list), list.length, false);
  }
  const msgIdx = argv.indexOf("--message");
  if (msgIdx >= 0) {
    const list = denylist();
    const text = readFileSync(argv[msgIdx + 1], "utf8")
      .split("\n")
      .map((l) => (l.startsWith("#") ? "" : l))
      .join("\n");
    return report(checkTexts([{ label: "commit message", text }], list), list.length, false);
  }
  const rangeIdx = argv.indexOf("--range");
  if (rangeIdx >= 0) {
    const list = denylist();
    const range = argv[rangeIdx + 1];
    const diff = git(["diff", "-U0", "--no-color", "--no-ext-diff", range.includes("...") ? range : range.replace("..", "...")]);
    return report([...checkDiff(diff, list), ...checkTexts(commitMessageSources(range.replace("...", "..")), list)], list.length, false);
  }
  console.log("usage: privacy-guard.mjs --ci | --staged | --message <file> | --range <a>..<b>");
  return 2;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
