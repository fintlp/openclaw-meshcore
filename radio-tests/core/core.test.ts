import { appendFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PeerAirtimeGuard } from "./airtime-guard.js";
import { parseLaunchctlPid } from "./gateway-health.js";
import { GatewayLogTail } from "./log-tail.js";
import { ReplayLedger } from "./replay-ledger.js";
import { formatSummary } from "./report.js";
import { runCases, type TestCase } from "./runner.js";
import { assertPeerIsNotGateway } from "./safety.js";
import { SafetyStop, isValidUtf8, makeNonce } from "./util.js";

const tmp = (): string => mkdtempSync(join(tmpdir(), "radio-core-"));

describe("airtime guard", () => {
  it("refuses a frame that would pass the per-run cap, before charging it", () => {
    const g = new PeerAirtimeGuard({ perRunMs: 3_000, perHourMs: 100_000 });
    g.charge(2_000, "a");
    expect(() => g.charge(1_500, "b")).toThrow(SafetyStop);
    expect(g.usedThisRunMs).toBe(2_000);
  });

  it("shares the one-hour cap across runs through its ledger file", () => {
    const path = join(tmp(), "ledger.json");
    let now = 1_000_000;
    const a = new PeerAirtimeGuard({ perRunMs: 100_000, perHourMs: 5_000, ledgerPath: path, now: () => now });
    a.charge(4_000, "first run");
    const b = new PeerAirtimeGuard({ perRunMs: 100_000, perHourMs: 5_000, ledgerPath: path, now: () => now });
    expect(() => b.charge(2_000, "second run")).toThrow(/one-hour cap/);
    now += 61 * 60_000;
    const c = new PeerAirtimeGuard({ perRunMs: 100_000, perHourMs: 5_000, ledgerPath: path, now: () => now });
    expect(() => c.charge(2_000, "an hour later")).not.toThrow();
    expect((statSync(path).mode & 0o777).toString(8)).toBe("600");
  });

  it("rejects nonsense estimates", () => {
    const g = new PeerAirtimeGuard({ perRunMs: 1_000, perHourMs: 1_000 });
    expect(() => g.charge(Number.NaN, "x")).toThrow(SafetyStop);
    expect(() => g.charge(-1, "x")).toThrow(SafetyStop);
  });
});

describe("gateway log tail", () => {
  it("sees only lines appended after the mark, across partial writes", async () => {
    const path = join(tmp(), "gateway.log");
    writeFileSync(path, "old line drop duplicate inbound\n");
    const t = new GatewayLogTail(path);
    t.open();
    const m = t.mark();
    appendFileSync(path, "[default] meshtastic: drop dup");
    expect(t.find(m, /drop duplicate inbound/)).toBeUndefined();
    appendFileSync(path, "licate inbound (sender !a packet 1)\nnext\n");
    expect(t.find(m, /drop duplicate inbound \(sender !a packet 1\)/)).toBeDefined();
    expect(t.since(m)).toHaveLength(2);
    const later = t.mark();
    setTimeout(() => appendFileSync(path, "reaction from !a on packet 9 queued\n"), 300);
    expect(await t.waitFor(later, /reaction from !a/, 3_000)).toContain("packet 9");
    expect(await t.waitFor(later, /never/, 600)).toBeUndefined();
  });

  it("follows a rotated (truncated) log", () => {
    const path = join(tmp(), "gateway.log");
    writeFileSync(path, "x".repeat(1000) + "\n");
    const t = new GatewayLogTail(path);
    t.open();
    const m = t.mark();
    writeFileSync(path, "fresh after rotation\n");
    expect(t.find(m, /fresh after rotation/)).toBeDefined();
    expect(t.rotations).toBe(1);
  });

  it("throws on open when the log is missing, but polling a vanished log does not throw", () => {
    const t = new GatewayLogTail(join(tmp(), "nope.log"));
    expect(() => t.open()).toThrow();
    expect(() => t.poll()).not.toThrow();
  });
});

describe("replay ledger", () => {
  it("picks the oldest unreplayed entry inside the age window and persists marks", () => {
    const path = join(tmp(), "replay.json");
    const now = Date.now();
    const l = new ReplayLedger(path);
    l.add({ peer: "!p", gateway: "!g", sentAt: now - 30 * 3600_000, text: "a", frameId: 1 });
    l.add({ peer: "!p", gateway: "!g", sentAt: now - 26 * 3600_000, text: "b", frameId: 2 });
    l.add({ peer: "!p", gateway: "!g", sentAt: now - 1 * 3600_000, text: "c", frameId: 3 });
    l.add({ peer: "!other", gateway: "!g", sentAt: now - 30 * 3600_000, text: "d", frameId: 4 });
    const pick = l.pick("!p", "!g", 24.5 * 3600_000, 29 * 86400_000, now)!;
    expect(pick.frameId).toBe(1);
    l.markReplayed(pick, now);
    const again = new ReplayLedger(path);
    expect(again.pick("!p", "!g", 24.5 * 3600_000, 29 * 86400_000, now)!.frameId).toBe(2);
    expect(JSON.parse(readFileSync(path, "utf8")).entries).toHaveLength(4);
  });

  it("starts empty on a corrupt file", () => {
    const path = join(tmp(), "replay.json");
    writeFileSync(path, "{not json");
    expect(new ReplayLedger(path).all()).toHaveLength(0);
  });
});

describe("safety", () => {
  it("refuses a peer at the gateway radio's address or on port 18789", async () => {
    await expect(assertPeerIsNotGateway({ peer: { transport: "tcp", host: "192.168.1.226", port: 5000 }, gatewayHosts: ["192.168.1.226"], forbiddenSerialPaths: [] })).rejects.toThrow(SafetyStop);
    await expect(assertPeerIsNotGateway({ peer: { transport: "tcp", host: "127.0.0.1", port: 18789 }, gatewayHosts: [], forbiddenSerialPaths: [] })).rejects.toThrow(/18789/);
    await expect(assertPeerIsNotGateway({ peer: { transport: "tcp", host: "192.168.1.230", port: 4403 }, gatewayHosts: ["192.168.1.225"], forbiddenSerialPaths: [] })).resolves.toBeUndefined();
  });

  it("refuses a forbidden serial port", async () => {
    await expect(assertPeerIsNotGateway({ peer: { transport: "serial", serialPath: "/dev/cu.usbmodem1" }, gatewayHosts: [], forbiddenSerialPaths: ["/dev/cu.usbmodem1"] })).rejects.toThrow(SafetyStop);
  });
});

describe("runner", () => {
  const ok: TestCase<object> = { id: "preflight", title: "p", covers: [], run: async () => ({ status: "PASS", summary: "ok" }) };
  const signal = new AbortController().signal;

  it("skips opt-in cases unless asked, and stops on SafetyStop", async () => {
    const ran: string[] = [];
    const cases: TestCase<object>[] = [
      ok,
      { id: "a", title: "a", covers: [], optIn: "stress", run: async () => (ran.push("a"), { status: "PASS", summary: "" }) },
      { id: "b", title: "b", covers: [], run: async () => { throw new SafetyStop("cap"); } },
      { id: "c", title: "c", covers: [], run: async () => (ran.push("c"), { status: "PASS", summary: "" }) },
    ];
    const r = await runCases(cases, {}, { optIns: new Set(), signal, log: () => undefined });
    expect(ran).toEqual([]);
    expect(r.stopped).toBe("cap");
    expect(r.results.map((x) => `${x.id}:${x.status}`)).toEqual(["preflight:PASS", "a:SKIP", "b:FAIL"]);
  });

  it("stops after a failed preflight and turns thrown errors into FAIL", async () => {
    const bad: TestCase<object> = { id: "preflight", title: "p", covers: [], run: async () => ({ status: "FAIL", summary: "no key" }) };
    const r1 = await runCases([bad, ok], {}, { optIns: new Set(), signal, log: () => undefined });
    expect(r1.stopped).toMatch(/preflight FAIL/);
    const boom: TestCase<object> = { id: "x", title: "x", covers: [], run: async () => { throw new Error("boom"); } };
    const r2 = await runCases([ok, boom], {}, { optIns: new Set(), signal, log: () => undefined });
    expect(r2.results[1]).toMatchObject({ status: "FAIL", summary: "error: boom" });
  });

  it("runs only the selected cases plus preflight", async () => {
    const ran: string[] = [];
    const mk = (id: string): TestCase<object> => ({ id, title: id, covers: [], run: async () => (ran.push(id), { status: "PASS", summary: "" }) });
    await runCases([mk("preflight"), mk("a"), mk("b")], {}, { only: ["b"], optIns: new Set(), signal, log: () => undefined });
    expect(ran).toEqual(["preflight", "b"]);
  });
});

describe("misc", () => {
  it("parses the PID from launchctl list output", () => {
    expect(parseLaunchctlPid('{\n\t"LimitLoadToSessionType" = "Aqua";\n\t"PID" = 4321;\n};')).toBe(4321);
    expect(parseLaunchctlPid('{\n\t"LastExitStatus" = 0;\n};')).toBeUndefined();
  });

  it("detects a chunk split inside a UTF-8 character", () => {
    const bytes = new TextEncoder().encode("äöü");
    expect(isValidUtf8(bytes)).toBe(true);
    expect(isValidUtf8(bytes.subarray(0, 3))).toBe(false);
  });

  it("makes distinct nonces without look-alike characters", () => {
    const n = new Set(Array.from({ length: 200 }, () => makeNonce()));
    expect(n.size).toBeGreaterThan(195);
    for (const x of n) expect(x).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
  });

  it("formats a plain summary", () => {
    const text = formatSummary({
      plugin: "x", startedAt: "s", finishedAt: "f", peer: {}, gateway: {},
      airtime: { peerRunMs: 1500, peerHourMs: 3000, gatewayObservedMs: 4000 },
      results: [{ id: "a", title: "a", covers: ["#1"], status: "PASS", summary: "fine", startedAt: "s", durationMs: 1 }],
    });
    expect(text).toContain("1 PASS, 0 FAIL, 0 INCONCLUSIVE, 0 SKIP");
    expect(text).toContain("PASS         a (#1): fine");
  });
});
