import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without type declarations
import { addedLinesFromDiff, approvalFromEvents, checkDiff, checkLine, checkTexts, parseDenylist } from "../scripts/privacy-guard.mjs";

// Synthetic private terms only. Never put real private data in this file.
const DENY = parseDenylist("# comment\nZebrafjord\nQuillbot\n+99 812 345 6789\nab\n");

describe("privacy guard: denylist", () => {
  it("parses terms, skips comments and too-short entries", () => {
    expect(DENY).toEqual(["Zebrafjord", "Quillbot", "+99 812 345 6789"]);
  });

  it("matches case-insensitively and never needs the term in the result", () => {
    const rules = checkLine("Greetings from zebrafjord!", DENY);
    expect(rules).toEqual(["denylist entry 1"]);
    expect(rules.join(" ")).not.toMatch(/zebrafjord/i);
  });

  it("matches a phone number written with other separators", () => {
    expect(checkLine('ownerAllowFrom: ["9981234-56789"]', DENY)).toContain("denylist entry 3");
    expect(checkLine("call 99 812 345 6789", DENY)).toContain("denylist entry 3");
  });

  it("matches whole words only, so a longer word that starts with a term is not a hit", () => {
    expect(checkLine("see github.com/zebrafjordx/repo", DENY)).toEqual([]);
    expect(checkLine("prezebrafjord", DENY)).toEqual([]);
    expect(checkLine("Zebrafjord, hello", DENY)).toEqual(["denylist entry 1"]);
    expect(checkLine("mail me at zebrafjord.example", DENY)).toEqual(["denylist entry 1"]);
    expect(checkLine("(Quillbot)", DENY)).toEqual(["denylist entry 2"]);
  });

  it("checks every occurrence, not only the first", () => {
    expect(checkLine("zebrafjordx and Zebrafjord", DENY)).toEqual(["denylist entry 1"]);
  });

  it("is clean without the private term", () => {
    expect(checkLine("Greetings from the valley!", DENY)).toEqual([]);
  });
});

describe("privacy guard: generic checks", () => {
  it("flags real-looking phone numbers and allows the 555-01xx examples", () => {
    expect(checkLine('senderId: "+4912345678901"')).toContain("phone number (use +1 555 01xx)");
    expect(checkLine('"whatsapp:+33612345678"')).toContain("phone number (use +1 555 01xx)");
    expect(checkLine('"whatsapp:+15555550123"')).toEqual([]);
    expect(checkLine("+1 555 0199")).toEqual([]);
    expect(checkLine("+4300000000")).toEqual([]);
  });

  it("does not take version numbers, limits or timestamps for phone numbers", () => {
    expect(checkLine("maximum: 9007199254740991")).toEqual([]);
    expect(checkLine("positionTime: 1790000000, version 2026.12.4")).toEqual([]);
  });

  it("flags IPv4 addresses outside the documentation ranges", () => {
    expect(checkLine('host: "192.168.7.42"')).toContain("IPv4 address (use 192.0.2.x, RFC 5737)");
    expect(checkLine('host: "10.1.2.3"')).toContain("IPv4 address (use 192.0.2.x, RFC 5737)");
    expect(checkLine('host: "192.0.2.10"')).toEqual([]);
    expect(checkLine("203.0.113.5 and 198.51.100.7 and 127.0.0.1")).toEqual([]);
    expect(checkLine("openclaw 2026.10.5.1 is not an address")).toEqual([]);
  });

  it("flags precise coordinates and allows the example values", () => {
    expect(checkLine('"lat": 45.812345, "lon": 9.123456')).toContain("precise coordinate (use the example coordinates)");
    expect(checkLine("latitudeI: 458123450, longitudeI: 91234560")).toContain(
      "precise fixed-point coordinate (use the example coordinates)",
    );
    expect(checkLine('"lat": 51.500729, "lon": -0.124625')).toEqual([]);
    expect(checkLine("latitudeI: 515007290, longitudeI: -1246250")).toEqual([]);
    expect(checkLine("textChunkLimit: 200.125 is not a position")).toEqual([]);
  });

  it("flags personal home paths and allows generic ones", () => {
    expect(checkLine("cd /Users/jdoe/Documents")).toContain("home directory path (use ~ or /Users/you)");
    expect(checkLine("cd /Users/you/Documents && ls ~/x")).toEqual([]);
  });

  it("flags personal email addresses and allows example and no-reply ones", () => {
    expect(checkLine("contact jdoe@mailprovider.net")).toContain("email address (use name@example.com)");
    expect(checkLine("name@example.com, noreply@anthropic.com, 1+x@users.noreply.github.com")).toEqual([]);
  });

  it("respects the allow marker", () => {
    expect(checkLine('host: "10.1.2.3" // privacy-guard: allow')).toEqual([]);
  });
});

describe("privacy guard: diffs and texts", () => {
  const diff = [
    "diff --git a/docs/a.md b/docs/a.md",
    "--- a/docs/a.md",
    "+++ b/docs/a.md",
    "@@ -3,0 +4,2 @@",
    '+host: "192.0.2.10"',
    '+host: "172.16.9.9"',
    "diff --git a/src/privacy-guard.test.ts b/src/privacy-guard.test.ts",
    "--- a/src/privacy-guard.test.ts",
    "+++ b/src/privacy-guard.test.ts",
    "@@ -1,0 +1 @@",
    '+host: "172.16.9.9"',
    "diff --git a/gone.md b/gone.md",
    "--- a/gone.md",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    '-host: "172.16.9.9"',
  ].join("\n");

  it("reads added lines with their new line numbers", () => {
    expect(addedLinesFromDiff(diff)[1]).toEqual({ file: "docs/a.md", line: 5, text: 'host: "172.16.9.9"' });
  });

  it("reports file and line, skips its own fixtures and removed lines", () => {
    expect(checkDiff(diff)).toEqual([{ label: "docs/a.md", line: 5, rules: ["IPv4 address (use 192.0.2.x, RFC 5737)"] }]);
  });

  it("checks PR titles, bodies and commit messages", () => {
    const findings = checkTexts(
      [
        { label: "pull request title", text: "docs: thanks Quillbot" },
        { label: "pull request body", text: "Tested on 192.0.2.10\nTested on 10.9.8.7" },
      ],
      DENY,
    );
    expect(findings).toEqual([
      { label: "pull request title", line: 1, rules: ["denylist entry 2"] },
      { label: "pull request body", line: 2, rules: ["IPv4 address (use 192.0.2.x, RFC 5737)"] },
    ]);
  });
});

describe("privacy guard: maintainer approval label", () => {
  const ev = (event: string, login: string, name = "privacy-approved") => ({ event, actor: { login }, label: { name } });

  it("counts the label only when an approver applied it last", () => {
    expect(approvalFromEvents([ev("labeled", "Owner")], ["owner"])).toBe(true);
    expect(approvalFromEvents([ev("labeled", "someone")], ["owner"])).toBe(false);
    expect(approvalFromEvents([ev("labeled", "owner"), ev("unlabeled", "owner"), ev("labeled", "someone")], ["owner"])).toBe(false);
  });

  it("clears the approval when the label is removed, for example after a new push", () => {
    expect(approvalFromEvents([ev("labeled", "owner"), ev("unlabeled", "github-actions[bot]")], ["owner"])).toBe(false);
  });

  it("ignores other labels and an empty approver list", () => {
    expect(approvalFromEvents([ev("labeled", "owner", "docs")], ["owner"])).toBe(false);
    expect(approvalFromEvents([ev("labeled", "owner")], [])).toBe(false);
  });
});
