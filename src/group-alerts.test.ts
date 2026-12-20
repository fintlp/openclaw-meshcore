import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendGroupAlert,
  DEFAULT_GROUP_ALERT_MAX_PER_HOUR,
  GROUP_ALERT_FEED_MAX_BYTES,
  GroupAlertGate,
  matchKeywords,
  pruneGroupAlertFeed,
  removeGroupAlertFeeds,
  resolveGroupAlertPolicy,
  setGroupAlertFeedPathForTests,
} from "./group-alerts.js";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-15T12:00:00.000Z");

describe("group alert policy", () => {
  it("is off by default and stays off without keywords", () => {
    expect(resolveGroupAlertPolicy().enabled).toBe(false);
    expect(resolveGroupAlertPolicy({ enabled: true }).enabled).toBe(false);
    expect(resolveGroupAlertPolicy({ enabled: true, keywords: ["  "] }).enabled).toBe(false);
    const on = resolveGroupAlertPolicy({ enabled: true, keywords: ["Repeater", "repeater", "Power  Cut"] });
    expect(on.enabled).toBe(true);
    expect(on.keywords).toEqual(["repeater", "power cut"]);
    expect(on.maxPerHour).toBe(DEFAULT_GROUP_ALERT_MAX_PER_HOUR);
    expect(DEFAULT_GROUP_ALERT_MAX_PER_HOUR).toBe(6);
  });
});

describe("keyword matching", () => {
  it("matches whole words case-insensitively in the text", () => {
    expect(matchKeywords("The REPEATER on the hill is down", ["repeater"])).toEqual(["repeater"]);
    expect(matchKeywords("repeaters everywhere", ["repeater"])).toEqual([]);
    expect(matchKeywords("training tonight", ["rain"])).toEqual([]);
    expect(matchKeywords("Rain tonight!", ["rain"])).toEqual(["rain"]);
  });

  it("matches phrases across extra whitespace and non-ASCII letters", () => {
    expect(matchKeywords("big  power\tcut in town", ["power cut"])).toEqual(["power cut"]);
    expect(matchKeywords("Stromausfall in der Straße", ["straße"])).toEqual(["straße"]);
    expect(matchKeywords("Straßenfest", ["straße"])).toEqual([]);
  });

  it("treats regex characters in keywords literally", () => {
    expect(matchKeywords("price is 5+5 today", ["5+5"])).toEqual(["5+5"]);
    expect(matchKeywords("55 today", ["5+5"])).toEqual([]);
  });
});

describe("keyword matching: scripts and emoji", () => {
  it("finds words in scripts without word boundaries", () => {
    expect(matchKeywords("今日は停電です", ["停電"])).toEqual(["停電"]);
    expect(matchKeywords("附近有地震吗", ["地震"])).toEqual(["地震"]);
    expect(matchKeywords("วันนี้ไฟดับครับ", ["ไฟดับ"])).toEqual(["ไฟดับ"]);
    expect(matchKeywords("정전이 있어요", ["정전"])).toEqual(["정전"]);
    expect(matchKeywords("الطوارئ الآن", ["طوارئ"])).toEqual(["طوارئ"]);
  });

  it("keeps the whole-word rule for scripts with boundaries", () => {
    expect(matchKeywords("Есть связь", ["связь"])).toEqual(["связь"]);
    expect(matchKeywords("Взаимосвязь", ["связь"])).toEqual([]);
    // The vowel sign after the keyword makes it another word (water, not leaf).
    expect(matchKeywords("\u092A\u093E\u0928\u0940", ["\u092A\u093E\u0928"])).toEqual([]);
    expect(matchKeywords("\u092A\u093E\u0928", ["\u092A\u093E\u0928"])).toHaveLength(1);
  });

  it("treats emoji variants as the same emoji, also next to a word", () => {
    expect(matchKeywords("\u2764 ok", resolveGroupAlertPolicy({ keywords: ["\u2764\uFE0F"] }).keywords)).toHaveLength(1);
    expect(matchKeywords("\u2764\uFE0F ok", resolveGroupAlertPolicy({ keywords: ["\u2764"] }).keywords)).toHaveLength(1);
    expect(matchKeywords("ok\u{1F44D}", resolveGroupAlertPolicy({ keywords: ["\u{1F44D}\u{1F3FD}"] }).keywords)).toHaveLength(1);
    expect(matchKeywords("Feuer\u{1F525}", ["\u{1F525}"])).toHaveLength(1);
  });

  it("hidden characters cannot split a keyword", () => {
    expect(matchKeywords("S\u200BO\u200DS", ["sos"])).toEqual(["sos"]);
  });
});

describe("GroupAlertGate", () => {
  let now = NOW;
  const clock = () => now;
  beforeEach(() => {
    now = NOW;
  });

  it("skips when off, out of channel scope, or without a match", () => {
    expect(new GroupAlertGate(resolveGroupAlertPolicy(), clock).decide(0, "repeater").decision).toEqual({
      action: "skip",
      reason: "off",
    });
    const gate = new GroupAlertGate(
      resolveGroupAlertPolicy({ enabled: true, keywords: ["repeater"], channels: [1] }),
      clock,
    );
    expect(gate.decide(0, "repeater down").decision).toEqual({ action: "skip", reason: "channel" });
    expect(gate.decide(1, "all fine").decision).toEqual({ action: "skip", reason: "no-match" });
    expect(gate.decide(1, "repeater down").decision).toEqual({ action: "write", suppressedBefore: 0 });
  });

  it("drops the same text within 10 minutes", () => {
    const gate = new GroupAlertGate(resolveGroupAlertPolicy({ enabled: true, keywords: ["sos"] }), clock);
    expect(gate.decide(0, "SOS at the lake").decision.action).toBe("write");
    now += 5 * 60_000;
    expect(gate.decide(0, "sos at the  lake").decision).toEqual({ action: "skip", reason: "duplicate" });
    now += 6 * 60_000;
    expect(gate.decide(0, "SOS at the lake").decision.action).toBe("write");
  });

  it("caps alerts per rolling hour and reports held-back matches on the next alert", () => {
    const gate = new GroupAlertGate(
      resolveGroupAlertPolicy({ enabled: true, keywords: ["net"], maxPerHour: 2 }),
      clock,
    );
    expect(gate.decide(0, "net 1").decision.action).toBe("write");
    expect(gate.decide(0, "net 2").decision.action).toBe("write");
    expect(gate.decide(0, "net 3").decision).toEqual({ action: "skip", reason: "rate-limited" });
    expect(gate.decide(0, "net 4").decision).toEqual({ action: "skip", reason: "rate-limited" });
    now += HOUR;
    expect(gate.decide(0, "net 5").decision).toEqual({ action: "write", suppressedBefore: 2 });
    expect(gate.decide(0, "net 6").decision).toEqual({ action: "write", suppressedBefore: 0 });
  });
});

describe("alert feed", () => {
  let feed: string;
  beforeEach(() => {
    feed = join(mkdtempSync(join(tmpdir(), "meshcore-alerts-")), "alerts.jsonl");
    setGroupAlertFeedPathForTests(feed);
  });
  afterEach(() => {
    setGroupAlertFeedPathForTests(undefined);
  });

  const alert = (at: number, text = "repeater down") => ({
    ts: new Date(at).toISOString(),
    channel: "channel:0",
    senderPubkeyPrefix: "aabbccdd1122",
    keywords: ["repeater"],
    text,
  });

  it("appends JSON lines with mode 0600 and omits a zero suppressed count", () => {
    appendGroupAlert({ ...alert(NOW), suppressed: 0 });
    appendGroupAlert({ ...alert(NOW + 1), suppressed: 3 }, "second");
    const lines = readFileSync(feed, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).not.toHaveProperty("suppressed");
    expect(lines[1]).toMatchObject({ suppressed: 3, accountId: "second" });
    expect(statSync(feed).mode & 0o777).toBe(0o600);
  });

  it("prune deletes the feed when its oldest entry is past retention, never rewrites it", () => {
    appendGroupAlert(alert(NOW - 73 * HOUR));
    appendGroupAlert(alert(NOW));
    pruneGroupAlertFeed(undefined, 72, NOW);
    expect(existsSync(feed)).toBe(false);
  });

  it("prune keeps a fresh feed", () => {
    appendGroupAlert(alert(NOW - HOUR));
    pruneGroupAlertFeed(undefined, 72, NOW);
    expect(readFileSync(feed, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("starts a new file once the feed reaches its size cap", () => {
    writeFileSync(feed, "x".repeat(GROUP_ALERT_FEED_MAX_BYTES));
    appendGroupAlert(alert(NOW));
    expect(readFileSync(feed, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("removeGroupAlertFeeds deletes the feed", () => {
    appendGroupAlert(alert(NOW));
    expect(removeGroupAlertFeeds()).toBe(1);
    expect(existsSync(feed)).toBe(false);
    expect(removeGroupAlertFeeds()).toBe(0);
  });
});
