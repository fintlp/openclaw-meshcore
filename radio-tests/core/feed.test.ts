import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { gatewayCall, heardStampOutcome, largestSameMoment, parseCliJson, pluginErrors, privateFields, radioHealthOutcome, readFeedResult } from "./feed.js";
import { openclawMessageSend } from "./gateway-cli.js";
import { formatSummary, type RunReport } from "./report.js";

const NOW = Date.UTC(2026, 0, 10);
const S = NOW / 1000;
const LIMITS = { maxNoiseFloorDbm: -100, maxDamagedPercent: 40 };

describe("dashboard feed", () => {
  it("passes the call to the CLI without a shell", async () => {
    const bin = join(mkdtempSync(join(tmpdir(), "radio-feed-")), "openclaw");
    writeFileSync(bin, '#!/bin/sh\nprintf \'{"args":"%s"}\' "$1 $2 $3 $4 $6"\n');
    chmodSync(bin, 0o755);
    expect(JSON.parse((await gatewayCall(bin, "x.dashboard.snapshot", { hours: 1 })).stdout)).toEqual({ args: "gateway call x.dashboard.snapshot --params --json" });
    expect((await gatewayCall(`${bin}-missing`, "x", {})).code).toBeNull();
  });

  it("uses the installed OpenClaw, not the clone's own copy that npx puts first", async () => {
    const root = mkdtempSync(join(tmpdir(), "radio-path-"));
    const fake = (dir: string, name: string): string => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "openclaw"), `#!/bin/sh\necho ${name}\n`);
      chmodSync(join(dir, "openclaw"), 0o755);
      return dir;
    };
    const path = [fake(join(root, "clone", "node_modules", ".bin"), "clone"), fake(join(root, "bin"), "installed"), "/bin", "/usr/bin"].join(delimiter);
    vi.stubEnv("PATH", path);
    try {
      expect((await gatewayCall("openclaw", "x", {})).stdout.trim()).toBe("installed");
      expect((await openclawMessageSend({ bin: "openclaw", channel: "x", target: "1", message: "m" })).stdout.trim()).toBe("installed");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("finds the account, also behind a line of other output", () => {
    const doc = { version: 1, accounts: [{ accountId: "default", nodes: [] }] };
    expect(parseCliJson(`note {not json}\n${JSON.stringify(doc)}\n`)).toEqual(doc);
    expect(readFeedResult({ code: 0, stdout: JSON.stringify(doc), stderr: "" }, "default")).toMatchObject({ account: { accountId: "default" } });
    expect(readFeedResult({ code: 0, stdout: JSON.stringify(doc), stderr: "" }, "second")).toMatchObject({ problem: expect.stringContaining("second") });
    expect(readFeedResult({ code: 1, stdout: "", stderr: "unknown method" }, "default")).toMatchObject({ problem: expect.any(String), evidence: ["unknown method"] });
    expect(readFeedResult({ code: 0, stdout: "", stderr: "" }, "default")).toMatchObject({ problem: expect.any(String) });
  });

  it("spots positions, keys and texts, but not names or counts", () => {
    expect(privateFields({ nodes: [{ id: "!a1b2c3d4", name: "Hilltop", lastHeard: 1 }], stations: { withPosition: 3 } })).toEqual([]);
    expect(privateFields({ nodes: [{ lat: 1 }, { x: "ab".repeat(32) }, { y: `${"A".repeat(43)}=` }], own: { publicKey: "k", text: null } }))
      .toEqual(["nodes[0].lat", "nodes[1].x (looks like a key)", "nodes[2].y (looks like a key)", "own.publicKey"]);
  });

  it("lets the packet count and the plugin's own warning pass, but no message text", () => {
    const warning = { kind: "noise", text: "Noise floor -90 dBm" };
    expect(privateFields({ packetKinds: { counts: { text: 7 } }, warnings: { open: [warning], past: [warning] } })).toEqual([]);
    expect(privateFields({ messages: [{ text: "hello" }], warnings: { nodes: [{ text: "x" }], open: [{ text: "ab".repeat(32) }] } }))
      .toEqual(["messages[0].text", "warnings.nodes[0].text", "warnings.open[0].text (looks like a key)"]);
  });

  it("spots a plugin that failed to register", () => {
    expect(pluginErrors("ok\n PluginDashboardDeclarationError: binding x\nfine")).toEqual(["PluginDashboardDeclarationError: binding x"]);
  });
});

describe("heard stamps after a restart", () => {
  const nodes = (times: number[], extra = {}) => ({ account: { accountId: "default", nodes: times.map((t, i) => ({ id: String(i), lastHeard: t, ...extra })) }, stderr: "" });

  it("fails when many stations share one moment", () => {
    expect(largestSameMoment([100, 1, 103, 105, 106, 0, Number.NaN])).toBe(3);
    const spread = [60, 200, 900, 4000].map((d) => S - d);
    expect(heardStampOutcome(nodes(spread), { suspicious: 3, nowMs: NOW }).status).toBe("PASS");
    expect(heardStampOutcome(nodes([...spread, S - 300, S - 299, S - 298]), { suspicious: 3, nowMs: NOW }).status).toBe("FAIL");
  });

  it("ignores stations that are not from the last day, over MQTT, or our own", () => {
    const same = [S - 300, S - 300, S - 300];
    expect(heardStampOutcome(nodes(same.map((t) => t - 90_000)), { suspicious: 3, nowMs: NOW }).status).toBe("PASS");
    expect(heardStampOutcome(nodes(same, { viaMqtt: true }), { suspicious: 3, nowMs: NOW }).status).toBe("PASS");
    expect(heardStampOutcome(nodes(same, { self: true }), { suspicious: 3, nowMs: NOW }).status).toBe("PASS");
    expect(heardStampOutcome({ problem: "no feed" }, { suspicious: 3 }).status).toBe("FAIL");
  });
});

describe("radio health", () => {
  it("passes a quiet site and warns on noise or damaged packets", () => {
    expect(radioHealthOutcome({ noiseFloorDbm: -112, received: 100, damaged: 5, ageMin: 3 }, LIMITS)).toMatchObject({ status: "PASS" });
    const bad = radioHealthOutcome({ noiseFloorDbm: -85, received: 97, damaged: 77, ageMin: 3 }, LIMITS);
    expect(bad).toMatchObject({ status: "INCONCLUSIVE", summary: "noise floor -85 dBm is above -100 dBm; 79 % of 97 packets were damaged (limit 40 %)" });
    expect(bad.siteWarning).toContain("may come from the site");
    const report = { plugin: "x", startedAt: "", finishedAt: "", peer: {}, gateway: {}, airtime: { peerRunMs: 0, peerHourMs: 0, gatewayObservedMs: 0 }, siteWarning: bad.siteWarning, results: [] } satisfies RunReport;
    expect(formatSummary(report)).toContain("\nWARNING: poor reception");
  });

  it("does not judge a handful of packets, old readings or none", () => {
    expect(radioHealthOutcome({ noiseFloorDbm: -112, received: 5, damaged: 5, ageMin: 3 }, LIMITS).status).toBe("PASS");
    for (const r of [{ noiseFloorDbm: -85, ageMin: 90 }, { noiseFloorDbm: -85 }, {}]) {
      const o = radioHealthOutcome(r, LIMITS);
      expect(o.status).toBe("INCONCLUSIVE");
      expect(o.siteWarning).toBeUndefined();
    }
  });
});
