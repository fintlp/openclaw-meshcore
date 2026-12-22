import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PeerAirtimeGuard } from "../core/airtime-guard.js";
import { GatewayLogTail } from "../core/log-tail.js";
import { ReplayLedger } from "../core/replay-ledger.js";
import { SafetyStop } from "../core/util.js";
import { chunking, dashboardFeed, dm, heardStamps, radioHealth, SILENT_CASES, ledgerChargedSince, mc1Reaction, preflight, reactionIn, replayFresh, replayOld, type McContext } from "./cases.js";
import { ConfigSchema } from "./config.js";
import type { HeardMessage } from "./peer.js";
import { parseMeshcoreReaction } from "../../src/reaction.js";

const GW = "a".repeat(64);
const PEER = "b1c2d3e4f5a6" + "0".repeat(52);

type React = (text: string, opts: { senderTimestamp?: number; attempt?: number }) => void;

function setup(react: React) {
  const dir = mkdtempSync(join(tmpdir(), "radio-mc-"));
  const logFile = join(dir, "gateway.log");
  writeFileSync(logFile, "");
  const cfg = ConfigSchema.parse({
    gateway: { publicKey: GW, host: "192.0.2.20", logFile, stateDir: join(dir, "state") },
    peer: { transport: "tcp", host: "192.0.2.41" },
  });
  const heard: HeardMessage[] = [];
  const gatewaySays = (text: string): void => {
    heard.push({ fromPrefix: GW.slice(0, 12), at: Date.now(), text, senderTimestamp: 1, pathLen: 255, txtType: 0 });
  };
  const log = (line: string): void => appendFileSync(logFile, `${line}\n`);
  const peer = {
    publicKeyHex: PEER,
    name: "test-peer",
    freqMhz: 869.618,
    radio: { bandwidthHz: 62500, spreadingFactor: 8, codingRate: 8, preambleSymbols: 32 },
    gatewayContact: { outPathLen: 0, advName: "gw" },
    heard,
    refreshGatewayContact: async () => undefined,
    textsFrom: (key: string, since: number) => heard.filter((h) => h.fromPrefix === key.slice(0, 12) && h.at >= since),
    airtimeMs: (n: number) => 1000 + n * 4,
    sendDm: async (_to: string, text: string, opts: { senderTimestamp?: number; attempt?: number }) => {
      const senderTimestamp = opts.senderTimestamp ?? 1_765_000_000;
      react(text, { ...opts, senderTimestamp });
      return { senderTimestamp, flood: false };
    },
  };
  const tail = new GatewayLogTail(logFile);
  tail.open();
  const ctx = {
    cfg,
    peer,
    tail,
    guard: new PeerAirtimeGuard({ perRunMs: 1e9, perHourMs: 1e9 }),
    ledger: new ReplayLedger(),
    signal: new AbortController().signal,
    log: () => undefined,
    runStartedAt: Date.now(),
    timeScale: 0.001,
    state: { answeredAt: [] },
  } as unknown as McContext;
  return { ctx, gatewaySays, log };
}

const nonceOf = (text: string): string => /RT (\w+)/.exec(text)![1]!;

describe("meshcore cases (fake peer, temp gateway.log)", () => {
  it("preflight stops when the peer is the gateway radio and fails outside the 10 % sub-band", async () => {
    const a = setup(() => undefined);
    (a.ctx.peer as { publicKeyHex: string }).publicKeyHex = GW;
    await expect(preflight.run(a.ctx)).rejects.toThrow(SafetyStop);
    const b = setup(() => undefined);
    (b.ctx.peer as unknown as { freqMhz: number }).freqMhz = 868.1;
    expect((await preflight.run(b.ctx)).status).toBe("FAIL");
    const c = setup(() => undefined);
    expect((await preflight.run(c.ctx)).status).toBe("PASS");
  });

  it("dm records the sender timestamp in the replay ledger", async () => {
    const s = setup((text) => s.gatewaySays(nonceOf(text)));
    expect((await dm.run(s.ctx)).status).toBe("PASS");
    expect(s.ctx.ledger.all()[0]!.frameId).toBe(1_765_000_000);
  });

  it("dm reports an unpaired peer with the approve command", async () => {
    const s = setup(() => {
      s.gatewaySays("[1/2] Pairing code: AB12CD");
      s.gatewaySays("[2/2] Ask the bot owner to approve with: openclaw pairing approve meshcore AB12CD");
    });
    const r = await dm.run(s.ctx);
    expect(r.status).toBe("INCONCLUSIVE");
    expect(r.summary).toContain("openclaw pairing approve meshcore AB12CD");
  });

  it("dm spots the host's pairing reply even when the first part lacks the word pairing", async () => {
    const s = setup(() => {
      s.gatewaySays("[1/3] OpenClaw: access not configured.\n\nYour MeshCore id: !b1c2d3e4f5a6");
      s.gatewaySays("[2/3] Pairing code:\n```\nAB12CD\n```");
      s.gatewaySays("[3/3] Ask the bot owner to approve with:\n```\nopenclaw pairing approve meshcore AB12CD\n```");
    });
    const r = await dm.run(s.ctx);
    expect(r.status).toBe("INCONCLUSIVE");
    expect(r.summary).toContain("openclaw pairing approve meshcore AB12CD");
  });

  it("sends reactions the plugin's own parser recognises", () => {
    expect(parseMeshcoreReaction(mc1Reaction("👍"), false)).toMatchObject({ emoji: "👍", format: "mc1" });
  });

  it("reaction passes only with the plugin line and no reply", async () => {
    const s = setup(() => s.log("meshcore: reaction account=default fingerprint=!b1c2d3e4f5a6 (mc1) queued for the session (no agent turn)"));
    s.ctx.state.dm = { senderTimestamp: 1, text: "x", sentAt: Date.now() };
    expect((await reactionIn.run(s.ctx)).status).toBe("PASS");
    const t = setup(() => t.gatewaySays("Thanks for the thumbs up!"));
    t.ctx.state.dm = { senderTimestamp: 1, text: "x", sentAt: Date.now() };
    expect((await reactionIn.run(t.ctx)).status).toBe("FAIL");
  });
  it("reaction passes only with the plugin line and no reply (gateway log file format)", async () => {
    const s = setup(() => s.log("[meshcore] reaction account=default fingerprint=!b1c2d3e4f5a6 (mc1) queued for the session (no agent turn)"));
    s.ctx.state.dm = { senderTimestamp: 1, text: "x", sentAt: Date.now() };
    expect((await reactionIn.run(s.ctx)).status).toBe("PASS");
    const t = setup(() => t.gatewaySays("Thanks for the thumbs up!"));
    t.ctx.state.dm = { senderTimestamp: 1, text: "x", sentAt: Date.now() };
    expect((await reactionIn.run(t.ctx)).status).toBe("FAIL");
  });

  it("reaction fails when the host ran an agent turn for it, even without a reply", async () => {
    const s = setup(() => s.log(`[turn/execution] visible channel turn dispatched with no queued reply payloads: channel=meshcore messageId=mc-dm-${s.ctx.peer.publicKeyHex}-1765000000-x sessionKey=agent:main:meshcore:direct:x`));
    s.ctx.state.dm = { senderTimestamp: 1, text: "x", sentAt: Date.now() };
    const r = await reactionIn.run(s.ctx);
    expect(r.status).toBe("FAIL");
    expect(r.summary).toContain("agent turn");
  });

  it("chunking checks size and [i/n] numbering", async () => {
    const s = setup(() => {
      s.gatewaySays("[1/2] " + "a".repeat(100));
      s.gatewaySays("[2/2] " + "b".repeat(50));
    });
    expect((await chunking.run(s.ctx)).status).toBe("PASS");
    const t = setup(() => {
      t.gatewaySays("[1/3] " + "a".repeat(100));
      t.gatewaySays("[3/3] " + "b".repeat(50));
    });
    expect((await chunking.run(t.ctx)).summary).toMatch(/numbered 3 parts, heard 2/);
    const u = setup(() => {
      u.gatewaySays("[1/2] " + "a".repeat(140));
      u.gatewaySays("[2/2] x");
    });
    expect((await chunking.run(u.ctx)).summary).toMatch(/over 127 B/);
  });

  it("replay-fresh re-sends the same timestamp with another attempt byte", async () => {
    const seen: Array<{ ts?: number; attempt?: number }> = [];
    const s = setup((_t, o) => {
      seen.push({ ts: o.senderTimestamp, attempt: o.attempt });
      s.log(`meshcore: drop duplicate inbound (sender !${PEER} ts ${o.senderTimestamp})`);
    });
    s.ctx.state.dm = { senderTimestamp: 1_765_000_123, text: "RT ABCDEF: hi", sentAt: Date.now() };
    expect((await replayFresh.run(s.ctx)).status).toBe("PASS");
    expect(seen).toEqual([{ ts: 1_765_000_123, attempt: 1 }]);
    const t = setup(() => t.gatewaySays("ABCDEF"));
    t.ctx.state.dm = { senderTimestamp: 1_765_000_123, text: "RT ABCDEF: hi", sentAt: Date.now() };
    expect((await replayFresh.run(t.ctx)).status).toBe("FAIL");
  });

  it("replay-24h expects the replay line for an old ledger entry", async () => {
    const s = setup((_t, o) => s.log(`meshcore: drop replayed DM (sender !${PEER} ts ${o.senderTimestamp} was first received more than 24 h ago)`));
    expect((await replayOld.run(s.ctx)).status).toBe("SKIP");
    s.ctx.ledger.add({ peer: PEER, gateway: GW, sentAt: Date.now() - 25 * 3600_000, text: "RT OLD: x", frameId: 1_764_900_000 });
    const r = await replayOld.run(s.ctx);
    expect(r.status).toBe("PASS");
    expect(r.summary).toMatch(/dropped as a replay/);
  });

  it("sums airtime ledger charges", () => {
    expect(ledgerChargedSince({ charges: [[5, 1], [10, 2]] }, 6)).toBe(2);
  });
});

describe("checks on the dashboard feed", () => {
  const account = (over = {}) => ({
    accountId: "default", selfId: GW.slice(0, 12), stations: { total: 5, heard1h: 0, heard24h: 0 }, nodes: [],
    own: { name: "Home Gateway", connectionState: "connected", noiseFloor: -112, packets: { recv: 60, recvErrors: 10 }, statsAt: new Date().toISOString() }, ...over,
  });
  const withFeed = (a: object, stderr = ""): McContext => {
    const { ctx } = setup(() => { throw new Error("these checks must not transmit"); });
    ctx.readFeed = async () => ({ account: a as never, stderr });
    return ctx;
  };

  it("pass on a healthy gateway and transmit nothing", async () => {
    for (const c of SILENT_CASES) expect((await c.run(withFeed(account()))).status, c.id).toBe("PASS");
  });

  it("radio-health counts good and damaged packets together", async () => {
    const own = { ...account().own, noiseFloor: -85, packets: { recv: 20, recvErrors: 77 } };
    const r = await radioHealth.run(withFeed(account({ own })));
    expect(r.status).toBe("INCONCLUSIVE");
    expect(r.siteWarning).toContain("79 % of 97 packets");
  });

  it("heard-stamps fails when a reconnect made saved stations look heard", async () => {
    const at = Date.now() / 1000 - 300;
    const nodes = ["a", "b", "c"].map((id, i) => ({ id, self: false, lastHeard: at + i }));
    expect((await heardStamps.run(withFeed(account({ nodes })))).status).toBe("FAIL");
  });

  it("dashboard-feed fails on private data, a plugin error or the wrong node", async () => {
    expect((await dashboardFeed.run(withFeed(account({ nodes: [{ id: "a", lat: 51.5 }] })))).summary).toContain("do not belong");
    expect((await dashboardFeed.run(withFeed(account(), "PluginDashboardDeclarationError: x"))).status).toBe("FAIL");
    expect((await dashboardFeed.run(withFeed(account({ selfId: "0".repeat(12) })))).status).toBe("FAIL");
    expect((await dashboardFeed.run(withFeed(account({ own: { connectionState: "disconnected" } })))).status).toBe("INCONCLUSIVE");
  });
});
