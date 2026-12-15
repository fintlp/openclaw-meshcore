import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildNodeStatusSnapshot,
  decodeNodeStationStats,
  readNodeStatusSnapshot,
  resetNodeStatusStateForTests,
  setNodeStatusPathForTests,
  updateNodeStationStats,
  updateNodeStatusOps,
  writeNodeStatusSnapshot,
} from "./node-status.js";
import { hexToBytes } from "./protocol.js";
import type { MeshcoreSelfInfo } from "./types.js";

function makeSelfInfo(overrides?: Partial<MeshcoreSelfInfo>): MeshcoreSelfInfo {
  return {
    type: 1,
    txPower: 22,
    maxTxPower: 23,
    publicKey: hexToBytes(
      "aabbccdd11223344556677889900aabbccddeeff00112233445566778899aabb",
    ),
    advLat: 48858900,
    advLon: 2294500,
    reserved: new Uint8Array(16),
    manualAddContacts: 0,
    radioFreq: 869_618_000,
    radioBw: 62_500,
    radioSf: 8,
    radioCr: 8,
    name: "TestNode",
    ...overrides,
  };
}

describe("node status snapshot", () => {
  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "meshcore-node-status-"));
    setNodeStatusPathForTests(join(dir, "node-status.json"));
  });

  afterEach(() => {
    resetNodeStatusStateForTests();
  });

  it("writes a snapshot from SelfInfo with decimal-degree position", () => {
    writeNodeStatusSnapshot(makeSelfInfo(), {
      connectionState: "connected",
      since: 1_700_000_000_000,
      reconnectCount: 1,
    });

    const snapshot = readNodeStatusSnapshot()!;
    expect(snapshot.name).toBe("TestNode");
    expect(snapshot.pubkey).toBe(
      "aabbccdd11223344556677889900aabbccddeeff00112233445566778899aabb",
    );
    expect(snapshot.type).toBe(1);
    expect(snapshot.radio).toEqual({
      freq: 869_618_000,
      bw: 62_500,
      sf: 8,
      cr: { raw: 8, resolved: "4/8" },
    });
    expect(snapshot.txPower).toBe(22);
    expect(snapshot.maxTxPower).toBe(23);
    expect(snapshot.manualAddContacts).toBe(0);
    expect(snapshot.position).toEqual({ lat: 48.8589, lon: 2.2945 });
    expect(snapshot.connectionState).toBe("connected");
    expect(snapshot.since).toBe(new Date(1_700_000_000_000).toISOString());
    expect(snapshot.reconnectCount).toBe(1);
  });

  it("resolves coding-rate denominator to fraction", () => {
    const snapshot = buildNodeStatusSnapshot(
      makeSelfInfo({ radioCr: 5 }),
      {
        connectionState: "connected",
        since: 1_700_000_000_000,
        reconnectCount: 0,
      },
    );
    expect(snapshot.radio.cr).toEqual({ raw: 5, resolved: "4/5" });
  });

  it("handles zero coding-rate denominator gracefully", () => {
    const snapshot = buildNodeStatusSnapshot(
      makeSelfInfo({ radioCr: 0 }),
      {
        connectionState: "connected",
        since: 1_700_000_000_000,
        reconnectCount: 0,
      },
    );
    expect(snapshot.radio.cr).toEqual({ raw: 0, resolved: "4/8" });
  });

  it("preserves restart metadata on connect", () => {
    writeNodeStatusSnapshot(makeSelfInfo(), {
      connectionState: "connected",
      since: 1_700_000_000_000,
      reconnectCount: 3,
      lastRestartReason: "health-monitor-restart",
      lastRestartAt: 1_700_000_000_000,
    });

    const snapshot = readNodeStatusSnapshot()!;
    expect(snapshot.reconnectCount).toBe(3);
    expect(snapshot.lastRestartReason).toBe("health-monitor-restart");
    expect(snapshot.lastRestartAt).toBe(new Date(1_700_000_000_000).toISOString());
  });

  it("updates operational fields without touching SelfInfo data", () => {
    writeNodeStatusSnapshot(makeSelfInfo(), {
      connectionState: "connected",
      since: 1_700_000_000_000,
      reconnectCount: 1,
    });

    updateNodeStatusOps({
      connectionState: "disconnected",
      since: new Date(1_700_000_001_000).toISOString(),
    });

    const snapshot = readNodeStatusSnapshot()!;
    expect(snapshot.name).toBe("TestNode");
    expect(snapshot.position).toEqual({ lat: 48.8589, lon: 2.2945 });
    expect(snapshot.connectionState).toBe("disconnected");
    expect(snapshot.since).toBe(new Date(1_700_000_001_000).toISOString());
    expect(snapshot.reconnectCount).toBe(1);
  });

  it("increments reconnectCount across health-monitor restarts", () => {
    writeNodeStatusSnapshot(makeSelfInfo(), {
      connectionState: "connected",
      since: 1_700_000_000_000,
      reconnectCount: 5,
    });

    const prior = readNodeStatusSnapshot();
    const reconnectCount = (prior?.reconnectCount ?? 0) + 1;
    updateNodeStatusOps({
      reconnectCount,
      lastRestartReason: "health-monitor-restart",
      lastRestartAt: new Date(1_700_000_000_000).toISOString(),
    });

    const snapshot = readNodeStatusSnapshot()!;
    expect(snapshot.reconnectCount).toBe(6);
    expect(snapshot.lastRestartReason).toBe("health-monitor-restart");
  });

  it("writes atomically (tmp + rename)", () => {
    const dir = mkdtempSync(join(tmpdir(), "meshcore-node-status-atomic-"));
    setNodeStatusPathForTests(join(dir, "node-status.json"));
    writeNodeStatusSnapshot(makeSelfInfo(), {
      connectionState: "connected",
      since: 1_700_000_000_000,
      reconnectCount: 1,
    });

    const files = new Set(
      readdirSync(dir).filter((f) => f.startsWith("node-status")),
    );
    expect(files).toEqual(new Set(["node-status.json"]));
  });

  it("returns undefined when no snapshot has been written", () => {
    expect(readNodeStatusSnapshot()).toBeUndefined();
  });

  it("includes battery voltage when provided", () => {
    writeNodeStatusSnapshot(makeSelfInfo(), {
      connectionState: "connected",
      since: 1_700_000_000_000,
      reconnectCount: 1,
    }, undefined, 4200);

    const snapshot = readNodeStatusSnapshot()!;
    expect(snapshot.batteryMv).toBe(4200);
  });

  it("preserves battery voltage on operational update", () => {
    writeNodeStatusSnapshot(makeSelfInfo(), {
      connectionState: "connected",
      since: 1_700_000_000_000,
      reconnectCount: 1,
    }, undefined, 3900);

    updateNodeStatusOps({ connectionState: "disconnected" });

    const snapshot = readNodeStatusSnapshot()!;
    expect(snapshot.batteryMv).toBe(3900);
    expect(snapshot.connectionState).toBe("disconnected");
  });

  it("carries lastAdvertAt/advertScope over from the previous snapshot on reconnect (#42)", () => {
    const lastAdvertAt = new Date(1_700_000_000_000).toISOString();
    writeNodeStatusSnapshot(makeSelfInfo(), {
      connectionState: "connected",
      since: 1_700_000_000_000,
      reconnectCount: 1,
    });
    updateNodeStatusOps({ lastAdvertAt, advertScope: "flood" });

    writeNodeStatusSnapshot(
      makeSelfInfo({ name: "TestNode2" }),
      {
        connectionState: "connected",
        since: 1_700_000_001_000,
        reconnectCount: 2,
      },
    );

    const snapshot = readNodeStatusSnapshot()!;
    expect(snapshot.name).toBe("TestNode2");
    expect(snapshot.reconnectCount).toBe(2);
    expect(snapshot.lastAdvertAt).toBe(lastAdvertAt);
    expect(snapshot.advertScope).toBe("flood");
  });

  it("does not invent lastAdvertAt/advertScope when the previous snapshot has none", () => {
    writeNodeStatusSnapshot(makeSelfInfo(), {
      connectionState: "connected",
      since: 1_700_000_000_000,
      reconnectCount: 1,
    });

    writeNodeStatusSnapshot(
      makeSelfInfo(),
      {
        connectionState: "connected",
        since: 1_700_000_001_000,
        reconnectCount: 2,
      },
    );

    const snapshot = readNodeStatusSnapshot()!;
    expect(snapshot.lastAdvertAt).toBeUndefined();
    expect(snapshot.advertScope).toBeUndefined();
  });
});

describe("station statistics (B-48)", () => {
  const T = Date.UTC(2026, 11, 15, 12, 0, 0);
  const core = { batteryMilliVolts: 4105, uptimeSecs: 86_400, errors: 0, queueLen: 1 };
  const radio = { noiseFloor: -112, lastRssi: -97, lastSnr: 6.25, txAirSecs: 420, rxAirSecs: 3_600 };
  const packets = {
    recv: 1200,
    sent: 80,
    nSentFlood: 30,
    nSentDirect: 50,
    nRecvFlood: 900,
    nRecvDirect: 300,
    nRecvErrors: 12,
  };

  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "meshcore-node-stats-"));
    setNodeStatusPathForTests(join(dir, "node-status.json"));
  });

  afterEach(() => {
    resetNodeStatusStateForTests();
  });

  it("decodes all three groups with readable names", () => {
    expect(decodeNodeStationStats({ core, radio, packets }, T)).toEqual({
      capturedAt: new Date(T).toISOString(),
      core: { batteryMv: 4105, uptimeSecs: 86_400, errors: 0, queueLen: 1 },
      radio: { noiseFloor: -112, lastRssi: -97, lastSnr: 6.25, txAirSecs: 420, rxAirSecs: 3_600 },
      packets: {
        recv: 1200,
        sent: 80,
        sentFlood: 30,
        sentDirect: 50,
        recvFlood: 900,
        recvDirect: 300,
        recvErrors: 12,
      },
    });
  });

  it("drops a group with a missing or out-of-range field, and keeps the rest", () => {
    const out = decodeNodeStationStats(
      {
        core: { ...core, batteryMilliVolts: "4105" },
        radio: { ...radio, lastRssi: 500 },
        packets: { ...packets, nRecvErrors: null },
      },
      T,
    )!;
    expect(out.core).toBeUndefined();
    expect(out.radio).toBeUndefined();
    expect(out.packets).toEqual({
      recv: 1200,
      sent: 80,
      sentFlood: 30,
      sentDirect: 50,
      recvFlood: 900,
      recvDirect: 300,
    });
    expect(decodeNodeStationStats({ radio: { noiseFloor: Number.NaN } }, T)).toBeUndefined();
    expect(decodeNodeStationStats({}, T)).toBeUndefined();
  });

  it("stores the reading in the status file, refreshes batteryMv, keeps it across a reconnect", () => {
    const stats = decodeNodeStationStats({ core, radio, packets }, T)!;
    updateNodeStationStats(stats);
    expect(readNodeStatusSnapshot()).toBeUndefined();

    writeNodeStatusSnapshot(makeSelfInfo(), { connectionState: "connected", since: T, reconnectCount: 1 });
    updateNodeStationStats(stats);
    let snapshot = readNodeStatusSnapshot()!;
    expect(snapshot.stats).toEqual(stats);
    expect(snapshot.batteryMv).toBe(4105);

    updateNodeStatusOps({ connectionState: "disconnected", since: new Date(T).toISOString() });
    writeNodeStatusSnapshot(makeSelfInfo(), { connectionState: "connected", since: T + 1, reconnectCount: 2 });
    snapshot = readNodeStatusSnapshot()!;
    expect(snapshot.stats).toEqual(stats);
    expect(snapshot.reconnectCount).toBe(2);
  });
});
