import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  appendGroupLogEntry,
  clearGroupLogFile,
  describeGroupLogFile,
  listGroupLogPaths,
  DEFAULT_GROUP_LOG_MAX_BYTES,
  DEFAULT_GROUP_LOG_RETENTION_HOURS,
  GROUP_LOG_PRUNE_INTERVAL_MS,
  pruneGroupLog,
  readGroupLogEntries,
  resetGroupLogStateForTests,
  resolveGroupLogLimits,
  setGroupLogPathForTests,
  type GroupLogEntry,
} from "./group-log.js";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-07T12:00:00.000Z");

function entry(text: string, at = NOW, extra: Partial<GroupLogEntry> = {}): GroupLogEntry {
  return { ts: new Date(at).toISOString(), channel: "channel:0", text, ...extra };
}

describe("group digest log", () => {
  let dir: string;
  let groupLogPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "meshcore-group-log-"));
    groupLogPath = join(dir, "group-log.jsonl");
    setGroupLogPathForTests(groupLogPath);
  });

  afterEach(() => {
    resetGroupLogStateForTests();
  });

  it("defaults to 72 hours and 5 MiB", () => {
    expect(DEFAULT_GROUP_LOG_RETENTION_HOURS).toBe(72);
    expect(DEFAULT_GROUP_LOG_MAX_BYTES).toBe(5 * 1024 * 1024);
    expect(resolveGroupLogLimits()).toEqual({ retentionHours: 72, maxBytes: 5 * 1024 * 1024 });
    expect(resolveGroupLogLimits({ retentionHours: 168 })).toEqual({
      retentionHours: 168,
      maxBytes: 5 * 1024 * 1024,
    });
  });

  it("appends entries as JSON lines", () => {
    appendGroupLogEntry(entry("hello group", NOW, { senderPubkeyPrefix: "aabbccdd1122", name: "TestNode" }), undefined, undefined, NOW);
    const entries = readGroupLogEntries();
    expect(entries).toEqual([entry("hello group", NOW, { senderPubkeyPrefix: "aabbccdd1122", name: "TestNode" })]);
    expect(readFileSync(groupLogPath, "utf8").endsWith("\n")).toBe(true);
  });

  it("supports missing optional fields", () => {
    appendGroupLogEntry(entry("anonymous broadcast"), undefined, undefined, NOW);
    const [only] = readGroupLogEntries();
    expect(only?.name).toBeUndefined();
  });

  it("tags non-default accounts", () => {
    appendGroupLogEntry(entry("second radio"), "shelf", undefined, NOW);
    expect(readGroupLogEntries("shelf")[0]?.accountId).toBe("shelf");
  });

  it("drops entries older than the retention window", () => {
    const old = JSON.stringify(entry("too old", NOW - 73 * HOUR));
    const edge = JSON.stringify(entry("just inside", NOW - 71 * HOUR));
    writeFileSync(groupLogPath, `${old}\n${edge}\n`);
    appendGroupLogEntry(entry("new"), undefined, undefined, NOW);
    expect(readGroupLogEntries().map((e) => e.text)).toEqual(["just inside", "new"]);
  });

  it("honours a custom retention", () => {
    writeFileSync(groupLogPath, `${JSON.stringify(entry("2h old", NOW - 2 * HOUR))}\n`);
    appendGroupLogEntry(entry("new"), undefined, { retentionHours: 1, maxBytes: 1_000_000 }, NOW);
    expect(readGroupLogEntries().map((e) => e.text)).toEqual(["new"]);
  });

  it("drops the oldest entries when the file is over maxBytes", () => {
    const limits = { retentionHours: 72, maxBytes: 2_000 };
    for (let i = 0; i < 40; i++) {
      appendGroupLogEntry(entry(`msg ${i} ${"x".repeat(60)}`), undefined, limits, NOW);
    }
    expect(statSync(groupLogPath).size).toBeLessThanOrEqual(2_000);
    const texts = readGroupLogEntries().map((e) => e.text);
    expect(texts.at(-1)).toMatch(/^msg 39 /);
    expect(texts.length).toBeGreaterThan(5);
    expect(texts[0]).not.toMatch(/^msg 0 /);
  });

  it("does not rewrite a full log for every further message", () => {
    const limits = { retentionHours: 72, maxBytes: 100_000 };
    let rewrites = 0;
    let inode: number | undefined;
    for (let i = 0; i < 2_000; i++) {
      appendGroupLogEntry(entry(`msg ${i} ${"x".repeat(60)}`), undefined, limits, NOW);
      const now = statSync(groupLogPath);
      // A prune pass replaces the file (temp file plus rename), an append does not.
      if (inode !== undefined && now.ino !== inode) rewrites += 1;
      inode = now.ino;
      expect(now.size).toBeLessThanOrEqual(limits.maxBytes);
    }
    expect(rewrites).toBeGreaterThan(5);
    expect(rewrites).toBeLessThan(50);
    expect(readGroupLogEntries().at(-1)?.text).toMatch(/^msg 1999 /);
  });

  it("leaves a log under the cap untrimmed on a routine prune", () => {
    const line = JSON.stringify(entry("x".repeat(60)));
    const count = 20;
    writeFileSync(groupLogPath, `${line}\n`.repeat(count));
    const size = statSync(groupLogPath).size;
    // 95% full: above the prune target, below the cap.
    pruneGroupLog(undefined, { retentionHours: 72, maxBytes: Math.ceil(size / 0.95) }, NOW);
    expect(readGroupLogEntries()).toHaveLength(count);
  });

  it("appends between prune passes and prunes again after the interval", () => {
    appendGroupLogEntry(entry("first"), undefined, undefined, NOW);
    // An entry that is already stale, written between passes, stays until the next pass.
    appendGroupLogEntry(entry("stale", NOW - 100 * HOUR), undefined, undefined, NOW + 1_000);
    expect(readGroupLogEntries()).toHaveLength(2);
    appendGroupLogEntry(entry("later"), undefined, undefined, NOW + GROUP_LOG_PRUNE_INTERVAL_MS);
    expect(readGroupLogEntries().map((e) => e.text)).toEqual(["first", "later"]);
  });

  it("drops a torn or corrupt line on prune", () => {
    writeFileSync(groupLogPath, `${JSON.stringify(entry("ok", NOW - HOUR))}\n{"ts":"2026-12-07T11:5`);
    pruneGroupLog(undefined, resolveGroupLogLimits(), NOW);
    expect(readFileSync(groupLogPath, "utf8")).toBe(`${JSON.stringify(entry("ok", NOW - HOUR))}\n`);
  });

  it("drops lines without a valid timestamp on prune", () => {
    writeFileSync(groupLogPath, `{"channel":"channel:0","text":"no ts"}\n{"ts":"nope","text":"bad"}\n`);
    pruneGroupLog(undefined, resolveGroupLogLimits(), NOW);
    expect(readGroupLogEntries()).toEqual([]);
  });

  it("creates the file readable by the owner only", () => {
    appendGroupLogEntry(entry("private"), undefined, undefined, NOW);
    expect(statSync(groupLogPath).mode & 0o777).toBe(0o600);
    pruneGroupLog(undefined, resolveGroupLogLimits(), NOW + GROUP_LOG_PRUNE_INTERVAL_MS);
    expect(statSync(groupLogPath).mode & 0o777).toBe(0o600);
  });

  it("leaves no temp file behind", () => {
    appendGroupLogEntry(entry("atomic"), undefined, undefined, NOW);
    pruneGroupLog(undefined, resolveGroupLogLimits(), NOW);
    expect(readdirSync(dir)).toEqual(["group-log.jsonl"]);
  });

  it("prune on a missing file is a no-op", () => {
    expect(() => pruneGroupLog(undefined, resolveGroupLogLimits(), NOW)).not.toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("returns an empty array when no log exists", () => {
    expect(readGroupLogEntries()).toEqual([]);
  });
});

describe("group log clearing (owner command)", () => {
  let path: string;
  beforeEach(() => {
    path = join(mkdtempSync(join(tmpdir(), "meshcore-group-clear-")), "group-log.jsonl");
    setGroupLogPathForTests(path);
  });
  afterEach(() => {
    resetGroupLogStateForTests();
  });

  it("removes entries up to and including the given time and keeps newer ones", () => {
    appendGroupLogEntry(entry("one", NOW - 2 * HOUR), undefined, undefined, NOW);
    appendGroupLogEntry(entry("two", NOW - HOUR), undefined, undefined, NOW);
    appendGroupLogEntry(entry("three", NOW), undefined, undefined, NOW);
    expect(clearGroupLogFile(path, NOW - HOUR)).toEqual({ removed: 2, kept: 1 });
    expect(readGroupLogEntries().map((e) => e.text)).toEqual(["three"]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("removes everything without a time and deletes the file", () => {
    appendGroupLogEntry(entry("one"), undefined, undefined, NOW);
    writeFileSync(path, `${readFileSync(path, "utf8")}{broken\n`);
    expect(clearGroupLogFile(path)).toEqual({ removed: 2, kept: 0 });
    expect(readdirSync(dirname(path))).toEqual([]);
    expect(clearGroupLogFile(path)).toEqual({ removed: 0, kept: 0 });
  });

  it("describes count and time range, and lists the test log", () => {
    expect(listGroupLogPaths()).toEqual([]);
    appendGroupLogEntry(entry("one", NOW - HOUR), undefined, undefined, NOW);
    appendGroupLogEntry(entry("two", NOW), undefined, undefined, NOW);
    expect(describeGroupLogFile(path)).toEqual({
      entries: 2,
      reactions: 0,
      oldest: new Date(NOW - HOUR).toISOString(),
      newest: new Date(NOW).toISOString(),
    });
    expect(listGroupLogPaths()).toEqual([path]);
  });
});
