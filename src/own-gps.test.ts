import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  type NodeGps,
  readNodeStatusSnapshot,
  resetNodeStatusStateForTests,
  setNodeStatusPathForTests,
  updateNodeGps,
  writeNodeStatusSnapshot,
} from "./node-status.js";
import { createOwnGpsReader, parseGpsSetting, parseGpsTelemetry } from "./own-gps.js";

const KEY = new Uint8Array(32).fill(7);
const NOW = Date.parse("2026-12-27T12:00:00Z");

const int24 = (value: number) => [(value >> 16) & 255, (value >> 8) & 255, value & 255];
const vars = (text: string) => new Uint8Array([21, ...new TextEncoder().encode(text)]);
const telemetry = (lpp: number[], key = KEY) => new Uint8Array([0x8b, 0, ...key.subarray(0, 6), ...lpp]);
const VOLTAGE = [1, 116, 1, 158];
const gpsValue = (lat: number, lon: number, altitude: number) => [
  1, 136, ...int24(Math.round(lat * 1e4)), ...int24(Math.round(lon * 1e4)), ...int24(Math.round(altitude * 100)),
];

/** A node on the companion link: `answer` gives the frames for each question. */
function link(answer: (question: Uint8Array) => Uint8Array[]) {
  const connection = Object.assign(new EventEmitter(), {
    asked: [] as number[],
    async sendToRadioFrame(question: Uint8Array) {
      connection.asked.push(question[0]!);
      for (const frame of answer(question)) connection.emit("rx", frame);
    },
  });
  return connection;
}

const reader = (connection: ReturnType<typeof link>, onGps: (gps: NodeGps) => void, publicKey: Uint8Array | undefined = KEY) =>
  createOwnGpsReader({ connection, publicKey, onGps, timeoutMs: 10, now: () => NOW });

describe("GPS of the own node", () => {
  it("reads the setting", () => {
    expect(parseGpsSetting(vars("gps:1"))).toBe("on");
    expect(parseGpsSetting(vars("other:1,gps:0"))).toBe("off");
    expect(parseGpsSetting(vars(""))).toBe("none");
  });

  it("reads the position behind other values, also south and west", () => {
    expect(parseGpsTelemetry(telemetry([...VOLTAGE, ...gpsValue(51.4779, -0.0015, 46.5)]))).toEqual({ lat: 51.4779, lon: -0.0015, altitude: 46.5 });
    expect(parseGpsTelemetry(telemetry(gpsValue(-51.4779, 0.0015, -3)))).toEqual({ lat: -51.4779, lon: 0.0015, altitude: -3 });
  });

  it("leaves the altitude out without a fix, and takes nothing from a broken answer", () => {
    expect(parseGpsTelemetry(telemetry(gpsValue(51.4779, -0.0015, 0)))).toEqual({ lat: 51.4779, lon: -0.0015 });
    expect(parseGpsTelemetry(telemetry(gpsValue(0, 0, 0)))).toBeUndefined();
    expect(parseGpsTelemetry(telemetry(gpsValue(91, 0, 5)))).toBeUndefined();
    expect(parseGpsTelemetry(telemetry(VOLTAGE))).toBeUndefined();
    expect(parseGpsTelemetry(telemetry([1, 77, 0, ...gpsValue(51.4779, -0.0015, 1)]))).toBeUndefined(); // unknown type, unknown length
    expect(parseGpsTelemetry(telemetry(gpsValue(51.4779, -0.0015, 1).slice(0, 7)))).toBeUndefined();
    expect(parseGpsTelemetry(new Uint8Array([0x8b]))).toBeUndefined();
  });

  it("asks for the setting once, and takes no telemetry of another node for its own", async () => {
    const stranger = new Uint8Array(32).fill(9);
    const node = link((question) =>
      question[0] === 40
        ? [vars("gps:1")]
        : [telemetry(gpsValue(48.8589, 2.2945, 9), stranger), telemetry([...VOLTAGE, ...gpsValue(51.4779, -0.0015, 46)])],
    );
    const onGps = vi.fn();
    const read = reader(node, onGps);
    await read();
    await read();
    expect(node.asked).toEqual([40, 39, 39]);
    expect(onGps).toHaveBeenLastCalledWith({ mode: "on", lat: 51.4779, lon: -0.0015, altitude: 46, capturedAt: "2026-12-27T12:00:00.000Z" });
    expect(node.listenerCount("rx")).toBe(0);
  });

  it("does not ask for a position while the GPS is off", async () => {
    const node = link(() => [vars("gps:0")]);
    const onGps = vi.fn();
    await reader(node, onGps)();
    expect(node.asked).toEqual([40]);
    expect(onGps).toHaveBeenCalledWith({ mode: "off", capturedAt: "2026-12-27T12:00:00.000Z" });
  });

  it("gives up after three questions without an answer, and never throws", async () => {
    const silent = link(() => []);
    const broken = link(() => {
      throw new Error("closed");
    });
    for (const node of [silent, broken]) {
      const onGps = vi.fn();
      const read = reader(node, onGps);
      for (let i = 0; i < 5; i += 1) await read();
      expect(node.asked).toHaveLength(3);
      expect(onGps).not.toHaveBeenCalled();
      expect(node.listenerCount("rx")).toBe(0);
    }
    const nameless = link(() => []);
    await createOwnGpsReader({ connection: nameless, publicKey: undefined, onGps: vi.fn() })();
    expect(nameless.asked).toEqual([]);
  });

  it("keeps the reading in the status file over a reconnect", () => {
    const dir = mkdtempSync(join(tmpdir(), "meshcore-own-gps-"));
    try {
      setNodeStatusPathForTests(join(dir, "status.json"));
      const gps: NodeGps = { mode: "on", lat: 51.4779, lon: -0.0015, capturedAt: new Date(NOW).toISOString() };
      updateNodeGps(gps);
      expect(readNodeStatusSnapshot()).toBeUndefined(); // no node known yet
      const self = { name: "Hilltop", publicKey: KEY, type: 1, radioFreq: 1, radioBw: 1, radioSf: 8, radioCr: 5, txPower: 1, maxTxPower: 1, manualAddContacts: 0, advLat: 0, advLon: 0 };
      const connect = () => writeNodeStatusSnapshot(self as never, { connectionState: "connected", since: NOW, reconnectCount: 0 });
      connect();
      updateNodeGps(gps);
      connect();
      expect(readNodeStatusSnapshot()?.gps).toEqual(gps);
    } finally {
      resetNodeStatusStateForTests();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
