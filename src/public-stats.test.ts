import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAirtimeState, recordNodeTxCounter } from "./airtime-budget.js";
import { rememberContact, resetContactBookForTests, setContactBookPathForTests } from "./contact-book.js";
import {
  resetNodeStatusStateForTests,
  setNodeStatusPathForTests,
  updateNodeStationStats,
  writeNodeStatusSnapshot,
} from "./node-status.js";
import { hexToBytes } from "./protocol.js";
import {
  buildPublicStatsReply,
  isPublicStatsRequest,
  PUBLIC_STATS_ACCOUNT_MAX,
  PUBLIC_STATS_SENDER_COOLDOWN_MS,
  reservePublicStatsReply,
  resetPublicStatsForTests,
} from "./public-stats.js";

const SELF = "aabbccdd11223344556677889900aabbccddeeff00112233445566778899aabb";
const PEER_A = "11".repeat(32);
const PEER_B = "22".repeat(32);
const PEER_OLD = "33".repeat(32);
const PEER_FUTURE = "44".repeat(32);
const NOW = 1_800_000_000_000;

function sender(n: number): string {
  return "!" + n.toString(16).padStart(64, "0");
}

describe("public stats request parsing", () => {
  it("matches exactly !stats in a DM, case and surrounding space ignored", () => {
    expect(isPublicStatsRequest("!stats", false)).toBe(true);
    expect(isPublicStatsRequest("  !STATS ", false)).toBe(true);
    expect(isPublicStatsRequest("!stats please", false)).toBe(false);
    expect(isPublicStatsRequest("stats", false)).toBe(false);
    expect(isPublicStatsRequest("!stats", true)).toBe(false);
  });
});

describe("public stats containment", () => {
  beforeEach(() => resetPublicStatsForTests());

  it("allows one reply per sender per cooldown", () => {
    expect(reservePublicStatsReply({ accountId: "a", senderNodeId: sender(1), nowMs: NOW }).ok).toBe(true);
    const again = reservePublicStatsReply({ accountId: "a", senderNodeId: sender(1), nowMs: NOW + 60_000 });
    expect(again).toEqual({ ok: false, reason: "cooldown" });
    const later = reservePublicStatsReply({
      accountId: "a",
      senderNodeId: sender(1),
      nowMs: NOW + PUBLIC_STATS_SENDER_COOLDOWN_MS + 1,
    });
    expect(later.ok).toBe(true);
  });

  it("caps replies per account across senders", () => {
    for (let n = 0; n < PUBLIC_STATS_ACCOUNT_MAX; n += 1) {
      expect(reservePublicStatsReply({ accountId: "a", senderNodeId: sender(n), nowMs: NOW + n }).ok).toBe(true);
    }
    expect(reservePublicStatsReply({ accountId: "a", senderNodeId: sender(99), nowMs: NOW + 10 })).toEqual({
      ok: false,
      reason: "budget",
    });
    // Another account has its own budget.
    expect(reservePublicStatsReply({ accountId: "b", senderNodeId: sender(99), nowMs: NOW + 10 }).ok).toBe(true);
  });

  it("gives the account slot back on release, but keeps the sender cooldown", () => {
    const reservations = [];
    for (let n = 0; n < PUBLIC_STATS_ACCOUNT_MAX; n += 1) {
      reservations.push(reservePublicStatsReply({ accountId: "a", senderNodeId: sender(n), nowMs: NOW + n }));
    }
    const last = reservations.at(-1)!;
    expect(last.ok).toBe(true);
    if (last.ok) last.release();
    expect(reservePublicStatsReply({ accountId: "a", senderNodeId: sender(PUBLIC_STATS_ACCOUNT_MAX - 1), nowMs: NOW + 20 }))
      .toEqual({ ok: false, reason: "cooldown" });
    expect(reservePublicStatsReply({ accountId: "a", senderNodeId: sender(50), nowMs: NOW + 20 }).ok).toBe(true);
  });

  it("keeps the tracked sender map bounded", () => {
    for (let n = 0; n < 1000; n += 1) {
      reservePublicStatsReply({
        accountId: "a",
        senderNodeId: sender(n),
        nowMs: NOW + n * PUBLIC_STATS_SENDER_COOLDOWN_MS,
      });
    }
    // The first sender was evicted, so it is no longer in cooldown state;
    // the account window is what limits it.
    const first = reservePublicStatsReply({
      accountId: "a",
      senderNodeId: sender(0),
      nowMs: NOW + 1000 * PUBLIC_STATS_SENDER_COOLDOWN_MS,
    });
    expect(first.ok).toBe(true);
  });
});

describe("public stats reply text", () => {
  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "meshcore-public-stats-"));
    setNodeStatusPathForTests(join(dir, "node-status.json"));
    setContactBookPathForTests(join(dir, "contacts.json"));
    clearAirtimeState();
  });

  afterEach(() => {
    resetNodeStatusStateForTests();
    resetContactBookForTests();
    setContactBookPathForTests(undefined);
    clearAirtimeState();
  });

  it("says only the count when nothing else is known", () => {
    expect(buildPublicStatsReply("default", NOW)).toBe("stats adv24h:0");
  });

  it("counts stations that advertised in 24 h without self or future times, and adds uptime, airtime and battery", () => {
    writeNodeStatusSnapshot(
      {
        type: 1,
        txPower: 22,
        maxTxPower: 23,
        publicKey: hexToBytes(SELF),
        advLat: 48858900,
        advLon: 2294500,
        reserved: new Uint8Array(16),
        manualAddContacts: 0,
        radioFreq: 869_618_000,
        radioBw: 62_500,
        radioSf: 8,
        radioCr: 8,
        name: "GatewayNode",
      },
      { connectionState: "connected", since: NOW - 1000, reconnectCount: 0 },
    );
    updateNodeStationStats({
      capturedAt: new Date(NOW).toISOString(),
      core: { batteryMv: 4050, uptimeSecs: 2 * 86_400 + 5 * 3600 + 120, errors: 0, queueLen: 0 },
    });
    // Counted from the station's own advert time; lastHeardAt (refreshed by
    // the contact sync) must not count.
    const nowS = Math.floor(NOW / 1000);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(NOW);
      rememberContact({ publicKey: hexToBytes(PEER_OLD), lastAdvert: nowS - 2 * 86_400 }, "default");
      rememberContact({ publicKey: hexToBytes(PEER_B), lastAdvert: nowS - 3600 }, "default");
      rememberContact({ publicKey: hexToBytes(PEER_A), lastAdvert: nowS - 60 }, "default");
      rememberContact({ publicKey: hexToBytes(PEER_FUTURE), lastAdvert: nowS + 86_400 }, "default");
      rememberContact({ publicKey: hexToBytes(SELF), lastAdvert: nowS - 10 }, "default");
    } finally {
      vi.useRealTimers();
    }
    recordNodeTxCounter("default", 10_000, NOW - 30 * 60_000);
    recordNodeTxCounter("default", 10_036, NOW);

    const reply = buildPublicStatsReply("default", NOW);
    expect(reply).toBe("stats adv24h:2 up:2d5h txair:1.0% bat:4.05V");
    // One packet, and nothing identifying.
    expect(Buffer.byteLength(reply, "utf8")).toBeLessThan(100);
    expect(reply).not.toContain("GatewayNode");
    expect(reply).not.toMatch(/48\.|2\.29|aabbcc|1111/);
  });
});
