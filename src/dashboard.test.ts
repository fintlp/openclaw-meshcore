import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rememberContact, resetContactBookForTests, setContactBookPathForTests } from "./contact-book.js";
import { dashboardAccountsFromConfig, handleDashboardRequest } from "./dashboard-method.js";
import {
  buildDashboardSnapshot,
  dashboardGroupLogReadsForTests,
  DASHBOARD_MAX_HOURS,
  resetDashboardCacheForTests,
  resolveDashboardHours,
  resolveHistoryDays,
} from "./dashboard.js";
import { resetGroupLogStateForTests, setGroupLogPathForTests } from "./group-log.js";
import { resetNodeStatusStateForTests, setNodeStatusPathForTests } from "./node-status.js";
import { countPacket, resetPacketKindsForTests } from "./packet-kinds.js";
import { hexToBytes } from "./protocol.js";
import { collectStationHistory } from "./station-history-source.js";
import { getRadioAlertStatePath, emptyRadioAlertState, setRadioAlertsDirForTests } from "./radio-alerts.js";
import { recordStationHistory, setStationHistoryPathForTests } from "./station-history.js";

const ACCT = "default";
const NOW_MS = Date.parse("2026-01-10T12:30:00Z");
const SELF = "11".repeat(32);
let dir: string;

const key = (byte: string) => hexToBytes(byte.repeat(32));

beforeEach(() => {
  resetDashboardCacheForTests();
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

// A station that advertised at `ms` (lastAdvert = its own clock). The contact
// is then synced again at NOW_MS, as a real contact sync does, which re-stamps
// lastHeardAt: the dashboard must not count that as "heard".
function heardAt(ms: number, entry: Parameters<typeof rememberContact>[0]) {
  vi.setSystemTime(ms);
  rememberContact({ ...entry, lastAdvert: Math.floor(ms / 1000) }, ACCT);
  vi.setSystemTime(NOW_MS);
  rememberContact({ ...entry, lastAdvert: Math.floor(ms / 1000) }, ACCT);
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
      radio: { freq: 869.618, bw: 62.5, sf: 8, cr: { raw: 8, resolved: "4/8" } },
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
    expect(a.own).toMatchObject({ name: "Gateway", batteryMv: 4100, noiseFloor: -112, lastSnr: 7.3, reconnectCount: 2, spreadingFactor: 8 });
    expect(a.packetKinds).toBeUndefined();
    countPacket(ACCT, "name", NOW_MS - 7_200_000);
    expect(buildDashboardSnapshot([{ accountId: ACCT }], { now: NOW_MS }).accounts[0]!.packetKinds).toEqual({ sinceS: 7200, counts: { name: 1 } });
    resetPacketKindsForTests();
    expect(a.stations).toMatchObject({ total: 3, heard1h: 1, heard24h: 2, withPosition: 1 });
    expect(a.stations.byRole24h).toEqual({ repeater: 1, chat: 1 });
    expect(a.stations.byHops24h).toEqual({ "1": 1, flood: 1 });
    expect(a.nodes[0]).toMatchObject({ name: "Gateway", self: true });
    const json = JSON.stringify(a);
    expect(json).not.toContain("22".repeat(32));
    expect(json).not.toMatch(/"lat"|"lon"|advLat|pubkey/);
  });

  it("leaves out stations with no or a far-future advert time, and shows no age for them", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    rememberContact({ publicKey: key("55"), advName: "No clock", outPathLen: 0, type: 2, lastAdvert: 0 }, ACCT);
    rememberContact({ publicKey: key("66"), advName: "Future", outPathLen: 0, type: 2, lastAdvert: NOW_MS / 1000 + 86_400 }, ACCT);
    rememberContact({ publicKey: key("77"), advName: "Slightly ahead", outPathLen: 0, type: 1, lastAdvert: NOW_MS / 1000 + 60 }, ACCT);
    const a = buildDashboardSnapshot([{ accountId: ACCT }], { now: NOW_MS }).accounts[0]!;
    expect(a.stations).toMatchObject({ total: 3, heard1h: 1, heard24h: 1 });
    expect(a.nodes[0]).toMatchObject({ name: "Slightly ahead", lastHeard: NOW_MS / 1000 });
    expect(a.nodes.filter((n) => n.lastHeard === 0).map((n) => n.name).sort()).toEqual(["Future", "No clock"]);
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
    expect(html).not.toMatch(/<script|<img|https?:\/\/(?!www\.w3\.org|github\.com\/fintlp\/openclaw-meshcore")/i);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain("47.12");
    expect(html).not.toContain("55".repeat(32));
  });

  it("ends with the credit footer by default, with the installed version", async () => {
    const { renderDashboardHtml } = await import("./dashboard-report.js");
    const { pluginVersion } = await import("./credit.js");
    const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")) as { version: string };
    expect(pluginVersion()).toBe(pkg.version);
    const snap = buildDashboardSnapshot([{ accountId: ACCT }], { now: NOW_MS });
    expect(snap.credit).toEqual({ plugin: "openclaw-meshcore", version: pkg.version, url: "https://github.com/fintlp/openclaw-meshcore" });
    expect(renderDashboardHtml(snap)).toContain(
      `<footer>Generated with <a href="https://github.com/fintlp/openclaw-meshcore">openclaw-meshcore v${pkg.version}</a> for OpenClaw by fintlp</footer>`,
    );
  });

  it("leaves the footer out when reportFooter is false", async () => {
    const { renderDashboardHtml } = await import("./dashboard-report.js");
    const snap = buildDashboardSnapshot([{ accountId: ACCT, reportFooter: false }], { now: NOW_MS });
    expect(snap.credit).toBeUndefined();
    expect(renderDashboardHtml(snap)).not.toContain("<footer");
    const viaConfig = dashboardAccountsFromConfig({ channels: { meshcore: { enabled: true, host: "192.0.2.10", reportFooter: false } } } as never);
    expect(viaConfig[0]?.reportFooter).toBe(false);
  });

  it("writes one 0600 file per configured account selection and replaces it", async () => {
    const { setReportDirForTests } = await import("./dashboard-report.js");
    const { handleReportRequest } = await import("./dashboard-method.js");
    setReportDirForTests(join(dir, "reports"));
    try {
      const cfg = () =>
        ({ channels: { meshcore: { enabled: true, host: "192.0.2.10", accounts: { second: { enabled: true, host: "192.0.2.11" } } } } }) as never;
      const results: Array<{ ok: boolean; payload?: { path: string; bytes: number } }> = [];
      const push = (ok: boolean, payload?: unknown) => results.push({ ok, payload: payload as never });
      handleReportRequest({}, push, cfg, NOW_MS);
      handleReportRequest({ accountId: "second" }, push, cfg, NOW_MS);
      handleReportRequest({}, push, cfg, NOW_MS);
      expect(results.every((r) => r.ok)).toBe(true);
      expect(readdirSync(join(dir, "reports")).sort()).toEqual(["meshcore-report.html", "meshcore-report.second.html"]);
      expect(statSync(results[0]!.payload!.path).mode & 0o777).toBe(0o600);
    } finally {
      setReportDirForTests(undefined);
    }
  });

  it("refuses an unknown accountId and writes nothing", async () => {
    const { setReportDirForTests } = await import("./dashboard-report.js");
    const { handleReportRequest } = await import("./dashboard-method.js");
    setReportDirForTests(join(dir, "reports"));
    try {
      const cfg = () => ({ channels: { meshcore: { enabled: true, host: "192.0.2.10" } } }) as never;
      const results: Array<{ ok: boolean; error?: { code: string } }> = [];
      const push = (ok: boolean, _payload?: unknown, error?: { code: string; message: string }) => results.push({ ok, error });
      handleReportRequest({ accountId: "../evil" }, push, cfg, NOW_MS);
      handleReportRequest({ accountId: "nobody" }, push, cfg, NOW_MS);
      handleReportRequest({ accountId: 42 }, push, cfg, NOW_MS);
      expect(results).toHaveLength(3);
      for (const r of results) {
        expect(r).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
      }
      let names: string[] = [];
      try {
        names = readdirSync(join(dir, "reports"));
      } catch {
        names = [];
      }
      expect(names).toEqual([]);
    } finally {
      setReportDirForTests(undefined);
    }
  });

  it("uses a random temp name, never follows a link at the old temp path and tightens the folder", async () => {
    const { setReportDirForTests, writeDashboardReport } = await import("./dashboard-report.js");
    const reports = join(dir, "reports");
    mkdirSync(reports, { mode: 0o755 });
    chmodSync(reports, 0o755);
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "untouched");
    symlinkSync(victim, join(reports, "meshcore-report.html.tmp"));
    setReportDirForTests(reports);
    try {
      const snap = buildDashboardSnapshot([{ accountId: ACCT }], { now: NOW_MS });
      const { path } = writeDashboardReport(snap);
      writeDashboardReport(snap);
      expect(readFileSync(victim, "utf8")).toBe("untouched");
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(reports).mode & 0o777).toBe(0o700);
      // only the final file and the planted link; no temp files left behind
      expect(readdirSync(reports).sort()).toEqual(["meshcore-report.html", "meshcore-report.html.tmp"]);
    } finally {
      setReportDirForTests(undefined);
    }
  });
});

describe("dashboard group log robustness and cache", () => {
  it("skips malformed group log rows instead of failing the snapshot", () => {
    const lines = [
      '{"ts": "2026-01-10T12:05:00Z", "channel": "channel:0", "senderPubkeyPrefix": "222222222222", "text": "ok"}',
      '{"ts": "2026-01-10T12:06:00Z", "channel": "channel:0", "senderPubkeyPrefix": "222222222222", "name": 5, "text": "x"}',
      '{"ts": "2026-01-10T12:07:00Z", "channel": null, "senderPubkeyPrefix": "222222222222", "text": "x"}',
      '{"ts": 1767960000000, "channel": "channel:0", "senderPubkeyPrefix": "222222222222", "text": "x"}',
      '{"ts": "2026-01-10T12:08:00Z", "channel": "channel:0", "senderPubkeyPrefix": 7, "text": "x"}',
      "null",
      "42",
      '"just a string"',
      "[1, 2]",
    ];
    writeFileSync(join(dir, "group.jsonl"), lines.join("\n") + "\n");
    const a = buildDashboardSnapshot([{ accountId: ACCT }], { now: NOW_MS, hours: 3 }).accounts[0]!;
    expect(a.groupLog.entries).toBe(1);
    expect(a.groupLog.perHour).toEqual([0, 0, 1]);
    expect(a.groupLog.topSenders).toEqual([{ name: "222222222222", count: 1 }]);
  });

  it("re-reads the group log only when it changed or the hour rolled over", () => {
    const path = join(dir, "group.jsonl");
    const row = (ts: string) => JSON.stringify({ ts, channel: "channel:0", senderPubkeyPrefix: "222222222222", text: "t" }) + "\n";
    writeFileSync(path, row("2026-01-10T12:05:00Z"));
    const fixed = new Date(NOW_MS - 60_000);
    utimesSync(path, fixed, fixed);
    const snap = (now = NOW_MS) => buildDashboardSnapshot([{ accountId: ACCT }], { now, hours: 3 }).accounts[0]!.groupLog;
    expect(snap().entries).toBe(1);
    expect(snap().entries).toBe(1);
    expect(dashboardGroupLogReadsForTests()).toBe(1);
    // a returned snapshot does not share arrays with the cache
    snap().perHour[2] = 99;
    expect(snap().perHour).toEqual([0, 0, 1]);
    expect(dashboardGroupLogReadsForTests()).toBe(1);

    appendFileSync(path, row("2026-01-10T12:20:00Z"));
    utimesSync(path, fixed, fixed);
    expect(snap().entries).toBe(2);
    expect(dashboardGroupLogReadsForTests()).toBe(2);

    // next hour: same file, new buckets
    expect(snap(NOW_MS + 3_600_000).perHour).toEqual([0, 2, 0]);
    expect(dashboardGroupLogReadsForTests()).toBe(3);
  });
});

describe("dashboard method registration", () => {
  it("registers the snapshot with operator.read and the report with operator.write", async () => {
    const { registerDashboardMethod } = await import("./dashboard-method.js");
    const { DASHBOARD_METHOD } = await import("./dashboard.js");
    const { REPORT_METHOD } = await import("./dashboard-report.js");
    const calls: Array<{ method: string; scope?: string }> = [];
    registerDashboardMethod({
      registerGatewayMethod: (method, _handler, opts) => calls.push({ method, scope: opts?.scope }),
    });
    expect(calls).toEqual([
      { method: DASHBOARD_METHOD, scope: "operator.read" },
      { method: REPORT_METHOD, scope: "operator.write" },
    ]);
  });
});

describe("station history in the feed", () => {
  beforeEach(() => setStationHistoryPathForTests(join(dir, "history.jsonl")));
  afterEach(() => setStationHistoryPathForTests(undefined));

  it("is absent while it is off, and holds daily numbers when it is on", () => {
    seed();
    addPacketCounters();
    const input = { accountId: ACCT };
    recordStationHistory(ACCT, 30, (now) => collectStationHistory(input, now), NOW_MS);
    expect(buildDashboardSnapshot([input], { now: NOW_MS }).accounts[0]!.stationHistory).toBeUndefined();
    const on = buildDashboardSnapshot([{ ...input, stationHistoryDays: 90 }], { now: NOW_MS, historyDays: "7" }).accounts[0]!;
    expect(on.stationHistory).toMatchObject({ retentionDays: 90, days: [{ date: "2026-01-10", samples: 1 }] });
    const gauges = on.stationHistory!.days[0]!.gauges;
    // the same numbers the dashboard shows for this moment
    expect(gauges.heard24h!.max).toBe(on.stations.heard24h);
    expect(gauges.known!.max).toBe(on.stations.total);
  });

  it("saves numbers only: no names, ids, keys or positions", () => {
    seed();
    addPacketCounters();
    recordStationHistory(ACCT, 30, (now) => collectStationHistory({ accountId: ACCT }, now), NOW_MS);
    const saved = JSON.parse(readFileSync(join(dir, "history.jsonl"), "utf8"));
    expect(saved).toEqual({
      ts: "2026-01-10T12:30:00.000Z",
      gauges: { known: 3, heard1h: 1, heard24h: 2, repeaters24h: 1, noiseFloorDbm: -112, batteryMv: 4100, linkRestarts: 2 },
      // recv counts good packets only; rx is good and damaged together
      counters: { rx: 50, rxBad: 20, tx: 4 },
      uptimeS: 9000,
    });
  });

  it("saves nothing before the radio has reported itself", () => {
    expect(collectStationHistory({ accountId: ACCT }, NOW_MS)).toBeUndefined();
  });

  it("leaves out own-radio readings that are too old", () => {
    seed();
    addPacketCounters();
    const later = collectStationHistory({ accountId: ACCT }, NOW_MS + 3 * 3_600_000)!;
    expect(later.gauges.noiseFloorDbm).toBeUndefined();
    expect(later.counters!.rx).toBeUndefined();
    expect(later.gauges.known).toBeGreaterThan(0);
  });

  it("clamps the requested days", () => {
    expect([undefined, "", "x", 0, 7.9, 9999].map(resolveHistoryDays)).toEqual([30, 30, 30, 1, 7, 90]);
  });
});

function addPacketCounters() {
  const file = join(dir, "status.json");
  const status = JSON.parse(readFileSync(file, "utf8"));
  status.stats.packets = { recv: 30, sent: 4, sentFlood: 1, sentDirect: 3, recvFlood: 20, recvDirect: 10, recvErrors: 20 };
  writeFileSync(file, JSON.stringify(status));
}

describe("link, hourly history and radio warnings in the feed", () => {
  beforeEach(() => {
    setStationHistoryPathForTests(join(dir, "history.jsonl"));
    setRadioAlertsDirForTests(dir);
  });
  afterEach(() => {
    setStationHistoryPathForTests(undefined);
    setRadioAlertsDirForTests(undefined);
  });
  const feed = (over = {}, hours = 24) =>
    buildDashboardSnapshot([{ accountId: ACCT, ...over }], { now: NOW_MS, hours }).accounts[0]!;

  it("shows the link to the radio", () => {
    expect(feed().link).toBeUndefined();
    writeFileSync(join(dir, "status.json"), JSON.stringify({ name: "Gateway", pubkey: SELF, connectionState: "disconnected", since: "2026-01-10T12:00:00.000Z", reconnectCount: 3 }));
    expect(feed().link).toEqual({ connected: false, since: "2026-01-10T12:00:00.000Z", restarts: 3 });
  });

  it("hands out the hourly lines inside the window, oldest first", () => {
    const line = (hoursAgo: number) =>
      JSON.stringify({ ts: new Date(NOW_MS - hoursAgo * 3_600_000).toISOString(), gauges: { noiseFloorDbm: -100 - hoursAgo }, counters: { rx: 1 } });
    writeFileSync(join(dir, "history.jsonl"), [line(30), line(20), line(1), line(-5)].join("\n"));
    expect(feed().history).toEqual({ days: 0, rows: [] });
    const { history } = feed({ stationHistoryDays: 90 });
    expect(history!.days).toBe(90);
    expect(history!.rows.map((row) => row.gauges.noiseFloorDbm)).toEqual([-120, -101]);
    expect(Object.keys(history!.rows[0]!)).toEqual(["ts", "gauges"]);
  });

  it("shows warnings only while they are on, and escapes them in the report", async () => {
    const { renderDashboardHtml } = await import("./dashboard-report.js");
    const since = NOW_MS - 7_200_000;
    const brief = { text: "Noise floor -88 dBm <b>", value: -88, limit: -95, unit: "dBm" };
    writeFileSync(
      getRadioAlertStatePath(ACCT),
      JSON.stringify({
        ...emptyRadioAlertState(),
        lastTick: NOW_MS - 60_000,
        active: { noise: { since, notifiedAt: since, brief, worst: brief } },
        past: [{ key: "quiet:aabbccdd1122", since, until: NOW_MS - 3_600_000, text: "Hilltop was quiet", value: 80, limit: 72, unit: "h" }],
        checks: { noise: "warning", reception: "low-traffic" },
      }),
    );
    const report = (over = {}) => renderDashboardHtml(buildDashboardSnapshot([{ accountId: ACCT, ...over }], { now: NOW_MS }));
    expect(feed().warnings).toMatchObject({ enabled: false, open: [], past: [] });
    expect(report()).not.toContain("Radio warnings");
    const radioAlerts = { enabled: true, watchNodes: [{ id: "aabbccdd1122", label: "Hilltop" }] };
    const { warnings } = feed({ radioAlerts });
    expect(warnings!.open).toEqual([{ id: `noise@${new Date(since).toISOString()}`, kind: "noise", since: new Date(since).toISOString(), ...brief }]);
    expect(warnings!.past[0]).toMatchObject({ kind: "quiet", node: { id: "aabbccdd1122", name: "Hilltop" } });
    const html = report({ radioAlerts });
    expect(html).toContain("Noise floor -88 dBm &lt;b&gt;");
    expect(html).toContain("too little traffic to judge");
    expect(html).toContain("Hilltop was quiet");
  });

  it("survives a damaged state file", () => {
    writeFileSync(getRadioAlertStatePath(ACCT), '{"version":1,"active":{"noise":{}},"ended":{},"lowBattery":{},"nodes":{},"past":[],"checks":{}}');
    expect(feed({ radioAlerts: { enabled: true } }).warnings).toMatchObject({ enabled: true, open: [] });
  });
});
