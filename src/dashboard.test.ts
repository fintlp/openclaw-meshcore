import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rememberContact, resetContactBookForTests, setContactBookPathForTests } from "./contact-book.js";
import { handleDashboardRequest } from "./dashboard-method.js";
import { buildDashboardSnapshot, DASHBOARD_MAX_HOURS, resolveDashboardHours } from "./dashboard.js";
import { resetGroupLogStateForTests, setGroupLogPathForTests } from "./group-log.js";
import { resetNodeStatusStateForTests, setNodeStatusPathForTests } from "./node-status.js";
import { hexToBytes } from "./protocol.js";

const ACCT = "default";
const NOW_MS = Date.parse("2026-01-10T12:30:00Z");
const SELF = "11".repeat(32);
let dir: string;

const key = (byte: string) => hexToBytes(byte.repeat(32));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "meshcore-dashboard-"));
  setContactBookPathForTests(join(dir, "contacts.json"));
  resetContactBookForTests();
  setGroupLogPathForTests(join(dir, "group.jsonl"));
  setNodeStatusPathForTests(join(dir, "status.json"));
});

afterEach(() => {
  vi.useRealTimers();
  resetContactBookForTests();
  setContactBookPathForTests(undefined);
  resetGroupLogStateForTests();
  setGroupLogPathForTests(undefined);
  resetNodeStatusStateForTests();
  rmSync(dir, { recursive: true, force: true });
});

function heardAt(ms: number, entry: Parameters<typeof rememberContact>[0]) {
  vi.setSystemTime(ms);
  rememberContact(entry, ACCT);
}

function seed() {
  vi.useFakeTimers();
  heardAt(NOW_MS, { publicKey: hexToBytes(SELF), advName: "Gateway", outPathLen: 0, type: 1 });
  heardAt(NOW_MS - 600_000, { publicKey: key("22"), advName: "Hill repeater", outPathLen: 1, type: 2, advLat: 47_000_000, advLon: 15_000_000 });
  heardAt(NOW_MS - 5 * 3_600_000, { publicKey: key("33"), advName: "Far", outPathLen: -1, type: 1 });
  heardAt(NOW_MS - 3 * 86_400_000, { publicKey: key("44"), advName: "Old", outPathLen: 2, type: 3 });
  vi.setSystemTime(NOW_MS);
  writeFileSync(
    join(dir, "status.json"),
    JSON.stringify({
      name: "Gateway",
      pubkey: SELF,
      connectionState: "connected",
      since: "2026-01-10T10:00:00.000Z",
      reconnectCount: 2,
      position: { lat: 47, lon: 15 },
      stats: {
        capturedAt: "2026-01-10T12:25:00.000Z",
        core: { batteryMv: 4100, uptimeSecs: 9000, errors: 0, queueLen: 0 },
        radio: { noiseFloor: -112, lastRssi: -90, lastSnr: 7.25, txAirSecs: 30, rxAirSecs: 60 },
      },
    }),
  );
}

describe("dashboard snapshot", () => {
  it("summarises contacts and the own node without positions or full keys", () => {
    seed();
    const a = buildDashboardSnapshot([{ accountId: ACCT }], { now: NOW_MS }).accounts[0]!;
    expect(a.selfId).toBe("111111111111");
    expect(a.own).toMatchObject({ name: "Gateway", batteryMv: 4100, noiseFloor: -112, lastSnr: 7.3, reconnectCount: 2 });
    expect(a.stations).toMatchObject({ total: 3, heard1h: 1, heard24h: 2, withPosition: 1 });
    expect(a.stations.byRole24h).toEqual({ repeater: 1, chat: 1 });
    expect(a.stations.byHops24h).toEqual({ "1": 1, flood: 1 });
    expect(a.nodes[0]).toMatchObject({ name: "Gateway", self: true });
    const json = JSON.stringify(a);
    expect(json).not.toContain("22".repeat(32));
    expect(json).not.toMatch(/"lat"|"lon"|advLat|pubkey/);
  });

  it("buckets the group log per hour and never exposes text", () => {
    const lines = [
      { ts: "2026-01-10T12:05:00Z", channel: "channel:0", senderPubkeyPrefix: "222222222222", name: "Hill", text: "secret one" },
      { ts: "2026-01-10T12:10:00Z", channel: "channel:0", senderPubkeyPrefix: "222222222222", name: "Hill", text: "secret two" },
      { ts: "2026-01-10T10:59:00Z", channel: "channel:1", senderPubkeyPrefix: "333333333333", text: "secret three" },
      { ts: "2026-01-01T00:00:00Z", channel: "channel:0", text: "too old" },
    ];
    writeFileSync(join(dir, "group.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\nnot json\n");
    const a = buildDashboardSnapshot([{ accountId: ACCT }], { now: NOW_MS, hours: 3 }).accounts[0]!;
    expect(a.groupLog.perHour).toEqual([1, 0, 2]);
    expect(a.groupLog.entries).toBe(4);
    expect(a.groupLog.topSenders).toEqual([
      { name: "Hill", count: 2 },
      { name: "333333333333", count: 1 },
    ]);
    expect(JSON.stringify(a)).not.toContain("secret");
  });

  it("clamps the window, filters by account and works without data", () => {
    expect(resolveDashboardHours("x")).toBe(72);
    expect(resolveDashboardHours(-5)).toBe(1);
    expect(resolveDashboardHours(1e6)).toBe(DASHBOARD_MAX_HOURS);
    const snap = buildDashboardSnapshot([{ accountId: ACCT }, { accountId: "b" }], { accountId: "b", now: NOW_MS });
    expect(snap.accounts.map((x) => x.accountId)).toEqual(["b"]);
    const a = snap.accounts[0]!;
    expect(a.own).toBeUndefined();
    expect(a.stations.total).toBe(0);
    expect(a.groupLog.perHour).toHaveLength(72);
  });
});

describe("dashboard gateway method", () => {
  it("answers with an empty snapshot when the config cannot be loaded", () => {
    let result: { ok: boolean; payload?: unknown } | undefined;
    handleDashboardRequest({}, (ok, payload) => (result = { ok, payload }), () => undefined, NOW_MS);
    expect(result?.ok).toBe(true);
    expect((result?.payload as { accounts: unknown[] }).accounts).toEqual([]);
  });

  it("reports an error instead of throwing", () => {
    let result: { ok: boolean; error?: { code: string } } | undefined;
    handleDashboardRequest(
      {},
      (ok, _p, error) => (result = { ok, error }),
      () => {
        throw new Error("boom");
      },
      NOW_MS,
    );
    expect(result).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
  });
});

describe("static HTML report", () => {
  it("is self-contained, escapes mesh text and leaves out positions and keys", async () => {
    const { renderDashboardHtml } = await import("./dashboard-report.js");
    vi.useFakeTimers();
    heardAt(NOW_MS, { publicKey: key("55"), advName: "<img src=x onerror=alert(1)>", outPathLen: 1, type: 1, advLat: 47_123_456, advLon: 15_000_000 });
    const html = renderDashboardHtml(buildDashboardSnapshot([{ accountId: ACCT }], { now: NOW_MS }));
    expect(html).not.toMatch(/<script|<img|https?:\/\/(?!www\.w3\.org)/i);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain("47.12");
    expect(html).not.toContain("55".repeat(32));
  });

  it("writes one 0600 file per account selection and replaces it", async () => {
    const { setReportDirForTests } = await import("./dashboard-report.js");
    const { handleReportRequest } = await import("./dashboard-method.js");
    const { readdirSync, statSync } = await import("node:fs");
    setReportDirForTests(join(dir, "reports"));
    try {
      const cfg = () => ({ channels: { meshcore: { enabled: true, host: "192.0.2.10" } } }) as never;
      const results: Array<{ ok: boolean; payload?: { path: string } }> = [];
      const push = (ok: boolean, payload?: unknown) => results.push({ ok, payload: payload as never });
      handleReportRequest({}, push, cfg, NOW_MS);
      handleReportRequest({ accountId: "../evil" }, push, cfg, NOW_MS);
      handleReportRequest({}, push, cfg, NOW_MS);
      expect(results.every((r) => r.ok)).toBe(true);
      expect(readdirSync(join(dir, "reports")).sort()).toEqual(["meshcore-report.___evil.html", "meshcore-report.html"]);
      expect(statSync(results[0]!.payload!.path).mode & 0o777).toBe(0o600);
    } finally {
      setReportDirForTests(undefined);
    }
  });
});
