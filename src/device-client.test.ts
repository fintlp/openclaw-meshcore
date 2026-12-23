import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAccountRadio } from "./airtime-budget.js";
import { MESHCORE_FALLBACK_RADIO } from "./lora-radio.js";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Constants } from "@liamcottle/meshcore.js";
import {
  attachSendConfirmedHandler,
  clearSendConfirmedStateForTests,
  connectMeshcoreDevice,
  disconnectMeshcoreDevice,
  getMeshcoreDevice,
  nodeIdToPubkey,
  resolveContactByNodeId,
  waitForSendConfirmed,
} from "./device-client.js";
import { hexToBytes } from "./protocol.js";
import {
  rememberContact,
  resetContactBookForTests,
  setContactBookPathForTests,
} from "./contact-book.js";
import {
  readNodeStatusSnapshot,
  resetNodeStatusStateForTests,
  setNodeStatusPathForTests,
} from "./node-status.js";

const fakeMode = vi.hoisted(() => ({
  mode: "full" as "full" | "no-self-info" | "sync-push" | "connect-error",
  selfInfoAdvLat: 0,
  selfInfoAdvLon: 0,
  setAdvertLatLongShouldFail: false,
  lastConnection: undefined as unknown,
  closeCalls: new WeakMap<object, number>(),
  channelInfo: undefined as undefined | ((idx: number) => unknown[]),
}));

vi.mock("@liamcottle/meshcore.js", async (importOriginal) => {
  const { EventEmitter } = await import("node:events");
  const original = await importOriginal<typeof import("@liamcottle/meshcore.js")>();

  // Mock fidelity note: this fake extends node:events EventEmitter, whose
  // emit() invokes listeners SYNCHRONOUSLY. The real meshcore.js connection
  // dispatches listener callbacks via setTimeout(fn, 0). Test correctness
  // holds under both models because what matters is listener presence at
  // emit-call time — but do not read a passing test here as proof that real
  // firmware pushes are zero-latency (#22).
  class FakeTCPConnection extends EventEmitter {
    constructor(
      public host: string,
      public port: number,
    ) {
      super();
      fakeMode.lastConnection = this;
    }

    async connect() {
      if (fakeMode.mode === "connect-error") {
        // Simulate a TCP-level connect failure (refused/unreachable) like the
        // real library: only the socket carries the reason, the connection
        // itself then reports a bare "disconnected".
        const socket = new EventEmitter();
        Object.assign(this, { socket });
        setTimeout(() => {
          socket.emit("error", new Error("connect ECONNREFUSED"));
          this.emit("disconnected");
        }, 0);
        return;
      }
      // Emit synchronously so the connect promise resolves immediately.
      this.emit("connected");
      if (fakeMode.mode === "sync-push") {
        // Simulate firmware that pushes SelfInfo during connect(), before any
        // post-connect listener could attach (race hypothesis #1).
        this.emitSelfInfo();
      }
    }

    private emitSelfInfo() {
      this.emit(original.Constants.ResponseCodes.SelfInfo, {
        type: 1,
        txPower: 20,
        maxTxPower: 22,
        publicKey: new Uint8Array(32).fill(2),
        advLat: fakeMode.selfInfoAdvLat,
        advLon: fakeMode.selfInfoAdvLon,
        reserved: new Uint8Array(0),
        manualAddContacts: 0,
        radioFreq: 868,
        radioBw: 125000,
        radioSf: 7,
        radioCr: 8,
        name: "testnode",
      });
    }

    async sendCommandAppStart() {
      if (fakeMode.mode === "no-self-info" || fakeMode.mode === "sync-push") {
        // no-self-info: simulate a node that never answers SelfInfo.
        // sync-push: SelfInfo was already emitted during connect(); do not
        // emit a duplicate here.
        return;
      }
      // Simulate firmware that only answers an explicit AppStart request
      // (no-push hypothesis #2).
      this.emitSelfInfo();
    }

    close() {
      fakeMode.closeCalls.set(this, (fakeMode.closeCalls.get(this) ?? 0) + 1);
      this.emit("disconnected");
    }

    setAdvertLatLongCalls: Array<{ lat: number; lon: number }> = [];

    async setAdvertLatLong(latitude: number, longitude: number) {
      this.setAdvertLatLongCalls.push({ lat: latitude, lon: longitude });
      if (fakeMode.setAdvertLatLongShouldFail) {
        throw new Error("setAdvertLatLong failed");
      }
    }

    async sendCommandDeviceQuery() {
      setImmediate(() => {
        this.emit(original.Constants.ResponseCodes.DeviceInfo, {
        firmwareVer: 1,
        reserved: new Uint8Array(0),
        firmware_build_date: "2026-10-01",
        manufacturerModel: "testmodel",
        });
      });
    }

    async sendCommandGetContacts() {
      setImmediate(() => {
        this.emit(original.Constants.ResponseCodes.Contact, {
        publicKey: new Uint8Array(32).fill(1),
        type: 0,
        flags: 0,
        outPathLen: 0,
        outPath: new Uint8Array(0),
        advName: "friend",
        lastAdvert: 0,
        advLat: 0,
        advLon: 0,
        lastMod: 0,
        });
        this.emit(original.Constants.ResponseCodes.EndOfContacts);
      });
    }

    async sendCommandGetBatteryVoltage() {
      setImmediate(() => {
        this.emit(original.Constants.ResponseCodes.BatteryVoltage, {
        batteryMilliVolts: 4200,
        });
      });
    }

    async sendCommandGetChannel(idx: number) {
      setImmediate(() => {
        const custom = fakeMode.channelInfo?.(idx);
        if (custom) {
          for (const reply of custom) {
            this.emit(original.Constants.ResponseCodes.ChannelInfo, reply);
          }
          return;
        }
        this.emit(original.Constants.ResponseCodes.ChannelInfo, {
        channelIdx: idx,
        name: `ch${idx}`,
        secret: Array.from(new Uint8Array(16).fill(idx)),
        });
      });
    }
  }

  return {
    ...original,
    TCPConnection: FakeTCPConnection,
  };
});

type FakeConnection = {
  on: (event: string | number, listener: (...args: unknown[]) => void) => unknown;
  off: (event: string | number, listener: (...args: unknown[]) => void) => unknown;
  emit: (event: string | number, ...args: unknown[]) => boolean;
};

function createFakeConnection(): FakeConnection {
  const emitter = new EventEmitter();
  return {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    emit: emitter.emit.bind(emitter),
  };
}

describe("waitForSendConfirmed per-frame ack correlation", () => {
  beforeEach(() => {
    clearSendConfirmedStateForTests();
  });

  afterEach(() => {
    clearSendConfirmedStateForTests();
  });

  it("releases only the waiter whose expectedAckCode matches the confirm", async () => {
    const connection = createFakeConnection();
    attachSendConfirmedHandler(connection as never, "acct-match");

    const waiting = waitForSendConfirmed({
      accountId: "acct-match",
      expectedAckCode: 42,
      timeoutMs: 50,
    });

    let settled = false;
    void waiting.then(() => {
      settled = true;
    });

    // A confirm with a different tag must NOT release the waiter.
    connection.emit(0x82, { ackCode: 7, roundTrip: 10 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(settled).toBe(false);

    // The matching tag releases it.
    connection.emit(0x82, { ackCode: 42, roundTrip: 10 });
    await expect(waiting).resolves.toEqual({ ackCode: 42, roundTrip: 10 });
  });

  it("never credits a confirm that matched no waiter to a later frame (no buffering)", async () => {
    const connection = createFakeConnection();
    attachSendConfirmedHandler(connection as never, "acct-stale");

    // A confirm for a frame whose waiter already timed out arrives with nobody
    // listening. It must be dropped, not buffered for a future frame.
    connection.emit(0x82, { ackCode: 9, roundTrip: 10 });

    // A waiter expecting that same tag later must time out — the stale confirm
    // is gone, so a real round trip is still required.
    const waiting = waitForSendConfirmed({
      accountId: "acct-stale",
      expectedAckCode: 9,
      timeoutMs: 20,
    });
    await expect(waiting).resolves.toEqual({ timeout: true });
  });

  it("ignores a waiter without an expected tag (fail-closed)", async () => {
    const connection = createFakeConnection();
    attachSendConfirmedHandler(connection as never, "acct-untagged");

    const waiting = waitForSendConfirmed({
      accountId: "acct-untagged",
      timeoutMs: 20,
    });
    // An arbitrary confirm must not release an uncorrelatable waiter.
    connection.emit(0x82, { ackCode: 123, roundTrip: 10 });
    await expect(waiting).resolves.toEqual({ timeout: true });
  });
});

describe("connectMeshcoreDevice numeric response code handshake", () => {
  let statusDir: string;

  beforeEach(() => {
    fakeMode.mode = "full";
    fakeMode.selfInfoAdvLat = 0;
    fakeMode.selfInfoAdvLon = 0;
    fakeMode.setAdvertLatLongShouldFail = false;
    fakeMode.channelInfo = undefined;
    statusDir = mkdtempSync(join(tmpdir(), "meshcore-device-client-"));
    setNodeStatusPathForTests(join(statusDir, "node-status.json"));
  });

  afterEach(() => {
    setNodeStatusPathForTests(undefined);
    resetNodeStatusStateForTests();
  });

  it("populates SelfInfo via active fetch and writes a full snapshot including capturedAt (no-push hypothesis)", async () => {
    const handle = await connectMeshcoreDevice({
      accountId: "acct-active-fetch",
      host: "127.0.0.1",
      port: 5000,
    });

    try {
      expect(handle.selfInfo).toBeDefined();
      expect(handle.selfInfo?.name).toBe("testnode");
      expect(handle.selfInfo?.publicKey).toEqual(new Uint8Array(32).fill(2));
      // Radio settings reach the airtime budget (SF7 -> 32-symbol preamble).
      expect(getAccountRadio("acct-active-fetch", MESHCORE_FALLBACK_RADIO)).toEqual({
        radio: { bandwidthHz: 125_000, spreadingFactor: 7, codingRate: 8, preambleSymbols: 32 },
        reported: true,
      });

      expect(handle.deviceInfo).toBeDefined();
      expect(handle.deviceInfo?.manufacturerModel).toBe("testmodel");

      expect(handle.contacts.length).toBe(1);
      expect(handle.contacts[0]?.advName).toBe("friend");

      expect(handle.batteryMv).toBe(4200);

      expect(handle.channels.length).toBe(8);
      expect(handle.channels[0]?.name).toBe("ch0");
      expect(handle.channels[7]?.name).toBe("ch7");
      expect(handle.connected).toBe(true);

      const snapshot = readNodeStatusSnapshot()!;
      expect(snapshot.name).toBe("testnode");
      expect(snapshot.pubkey).toBe("0202020202020202020202020202020202020202020202020202020202020202");
      expect(snapshot.capturedAt).toBeDefined();
      expect(snapshot.connectionState).toBe("connected");
    } finally {
      await disconnectMeshcoreDevice("acct-active-fetch");
    }
  });

  it("captures a synchronous SelfInfo push during connect and writes a full snapshot (race hypothesis)", async () => {
    fakeMode.mode = "sync-push";
    const handle = await connectMeshcoreDevice({
      accountId: "acct-sync-push",
      host: "127.0.0.1",
      port: 5000,
    });

    try {
      expect(handle.selfInfo).toBeDefined();
      expect(handle.selfInfo?.name).toBe("testnode");

      const snapshot = readNodeStatusSnapshot()!;
      expect(snapshot.name).toBe("testnode");
      expect(snapshot.capturedAt).toBeDefined();
      expect(snapshot.connectionState).toBe("connected");
    } finally {
      await disconnectMeshcoreDevice("acct-sync-push");
    }
  });

  it("removes the pre-connect SelfInfo listener when the TCP connect fails (#22)", async () => {
    fakeMode.mode = "connect-error";
    await expect(
      connectMeshcoreDevice({
        accountId: "acct-connect-error",
        host: "127.0.0.1",
        port: 5000,
      }),
    ).rejects.toThrow("ECONNREFUSED");

    // The failed connection must NOT still carry the fetcher's early SelfInfo
    // listener (the leak the reviewer flagged: fetch() never ran, so without
    // the dispose-on-failure path nothing ever removed it).
    const connection = fakeMode.lastConnection as EventEmitter;
    expect(connection.listenerCount(Constants.ResponseCodes.SelfInfo)).toBe(0);

    // The never-connected handle is dropped, so a later probe or send cannot
    // mistake it for a channel connection.
    expect(getMeshcoreDevice("acct-connect-error")).toBeUndefined();
  });

  it("closes the failed socket so it cannot take the node's companion slot later", async () => {
    fakeMode.mode = "connect-error";
    await expect(
      connectMeshcoreDevice({ accountId: "acct-connect-close", host: "127.0.0.1", port: 5000 }),
    ).rejects.toThrow("ECONNREFUSED");

    expect(fakeMode.closeCalls.get(fakeMode.lastConnection as object)).toBe(1);
  });

  it("disconnect closes the socket once and leaves no timer running", async () => {
    await connectMeshcoreDevice({ accountId: "acct-disconnect-timer", host: "192.0.2.10", port: 5000 });
    const connection = fakeMode.lastConnection as object;
    vi.useFakeTimers();
    try {
      await disconnectMeshcoreDevice("acct-disconnect-timer");
      expect(getMeshcoreDevice("acct-disconnect-timer")).toBeUndefined();
      expect(fakeMode.closeCalls.get(connection)).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a cleanup of an older connection leaves the current one alone", async () => {
    const current = await connectMeshcoreDevice({ accountId: "acct-stale-cleanup", host: "192.0.2.10", port: 5000 });
    const connection = fakeMode.lastConnection as object;
    const older = { ...current } as typeof current;
    await disconnectMeshcoreDevice("acct-stale-cleanup", older);
    expect(getMeshcoreDevice("acct-stale-cleanup")).toBe(current);
    expect(fakeMode.closeCalls.get(connection) ?? 0).toBe(0);
    await disconnectMeshcoreDevice("acct-stale-cleanup", current);
    expect(getMeshcoreDevice("acct-stale-cleanup")).toBeUndefined();
    expect(fakeMode.closeCalls.get(connection)).toBe(1);
  });

  it("writes pending contact-book changes on disconnect", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "meshcore-flush-")), "contacts.json");
    setContactBookPathForTests(path);
    resetContactBookForTests();
    try {
      rememberContact({ publicKey: new Uint8Array(32).fill(1), advName: "One" }, "acct-flush");
      rememberContact({ publicKey: new Uint8Array(32).fill(2), advName: "Two" }, "acct-flush");
      expect(JSON.parse(readFileSync(path, "utf8")).contacts).toHaveLength(1);
      await disconnectMeshcoreDevice("acct-flush");
      expect(JSON.parse(readFileSync(path, "utf8")).contacts).toHaveLength(2);
    } finally {
      resetContactBookForTests();
      setContactBookPathForTests(undefined);
    }
  });

  it("disconnect swallows a throwing close()", async () => {
    const handle = await connectMeshcoreDevice({ accountId: "acct-close-throws", host: "192.0.2.10", port: 5000 });
    handle.connection.close = () => {
      throw new Error("socket already destroyed");
    };
    await expect(disconnectMeshcoreDevice("acct-close-throws")).resolves.toBeUndefined();
    expect(getMeshcoreDevice("acct-close-throws")).toBeUndefined();
  });

  it("isolates a lost SelfInfo response so DeviceInfo, contacts, channels and battery still populate (issue #20)", async () => {
    fakeMode.mode = "no-self-info";
    const handle = await connectMeshcoreDevice({
      accountId: "acct-no-selfinfo",
      host: "127.0.0.1",
      port: 5000,
      handshakeTimeoutMs: 50,
    });

    try {
      expect(handle.selfInfo).toBeUndefined();

      expect(handle.deviceInfo).toBeDefined();
      expect(handle.deviceInfo?.manufacturerModel).toBe("testmodel");

      expect(handle.contacts.length).toBe(1);
      expect(handle.contacts[0]?.advName).toBe("friend");

      expect(handle.batteryMv).toBe(4200);

      expect(handle.channels.length).toBe(8);
      expect(handle.channels[0]?.name).toBe("ch0");

      // SelfInfo failure must write an ops-only snapshot and must not leak
      // the early/push listener.
      const raw = JSON.parse(readFileSync(join(statusDir, "node-status.json"), "utf8"));
      expect(raw.pubkey).toBeUndefined();
      expect(raw.connectionState).toBe("connected");
      expect(raw.reconnectCount).toBe(0);
      expect(handle.connection.listenerCount(Constants.ResponseCodes.SelfInfo)).toBe(0);
      expect(handle.connection.listenerCount(Constants.ResponseCodes.DeviceInfo)).toBe(0);
      expect(handle.connection.listenerCount(Constants.ResponseCodes.Contact)).toBe(0);
      expect(handle.connection.listenerCount(Constants.ResponseCodes.EndOfContacts)).toBe(0);
      expect(handle.connection.listenerCount(Constants.ResponseCodes.ChannelInfo)).toBe(0);
      expect(handle.connection.listenerCount(Constants.ResponseCodes.BatteryVoltage)).toBe(0);
    } finally {
      await disconnectMeshcoreDevice("acct-no-selfinfo");
    }
  });

  it("fails the connect at once when the connection drops during the handshake", async () => {
    // An earlier connection left a node status with "connected".
    await connectMeshcoreDevice({ accountId: "acct-drop", host: "127.0.0.1", port: 5000 });
    expect(readNodeStatusSnapshot("acct-drop")?.connectionState).toBe("connected");
    fakeMode.mode = "no-self-info";
    const connecting = connectMeshcoreDevice({
      accountId: "acct-drop",
      host: "127.0.0.1",
      port: 5000,
      // Far longer than the test: only the drop can end the wait.
      handshakeTimeoutMs: 60_000,
    });
    const outcome = connecting.then(
      () => "connected",
      (error: Error) => error.message,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    const connection = fakeMode.lastConnection as EventEmitter & {
      sendCommandDeviceQuery: () => Promise<void>;
    };
    const deviceQuery = vi.spyOn(connection, "sendCommandDeviceQuery");
    connection.emit("disconnected");
    expect(await outcome).toMatch(/dropped while reading the node state/);
    expect(getMeshcoreDevice("acct-drop")).toBeUndefined();
    expect(fakeMode.closeCalls.get(connection)).toBe(1);
    expect(readNodeStatusSnapshot("acct-drop")?.connectionState).toBe("disconnected");
    expect(deviceQuery).not.toHaveBeenCalled();
  });

  it("marks the handle as not connected when the connection drops later", async () => {
    const handle = await connectMeshcoreDevice({
      accountId: "acct-drop-later",
      host: "127.0.0.1",
      port: 5000,
    });
    expect(handle.connected).toBe(true);
    handle.connection.emit("disconnected");
    expect(handle.connected).toBe(false);
    await disconnectMeshcoreDevice("acct-drop-later");
  });

  it("skips advert position correction when advertLat/advertLon are unset", async () => {
    const handle = await connectMeshcoreDevice({
      accountId: "acct-no-advert-override",
      host: "127.0.0.1",
      port: 5000,
    });

    try {
      const conn = handle.connection as unknown as { setAdvertLatLongCalls: Array<{ lat: number; lon: number }> };
      expect(conn.setAdvertLatLongCalls).toHaveLength(0);
      const snapshot = readNodeStatusSnapshot()!;
      expect(snapshot.position).toEqual({ lat: 0, lon: 0 });
    } finally {
      await disconnectMeshcoreDevice("acct-no-advert-override");
    }
  });

  it("applies advert position correction when config differs beyond epsilon", async () => {
    fakeMode.selfInfoAdvLat = 48_858900;
    fakeMode.selfInfoAdvLon = 2_294500;

    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const handle = await connectMeshcoreDevice({
      accountId: "acct-advert-correct",
      host: "127.0.0.1",
      port: 5000,
      advertLat: 50.123456,
      advertLon: 10.987654,
    });

    try {
      const conn = handle.connection as unknown as { setAdvertLatLongCalls: Array<{ lat: number; lon: number }> };
      // The wire format requires int32 degrees * 1e6, so the call receives
      // scaled integers even though config and logs stay in decimal degrees.
      expect(conn.setAdvertLatLongCalls).toEqual([
        { lat: 50_123456, lon: 10_987654 },
      ]);
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining("corrected advertised position"),
      );
      const snapshot = readNodeStatusSnapshot()!;
      expect(snapshot.position.lat).toBeCloseTo(50.123456, 6);
      expect(snapshot.position.lon).toBeCloseTo(10.987654, 6);
    } finally {
      consoleSpy.mockRestore();
      await disconnectMeshcoreDevice("acct-advert-correct");
    }
  });

  it("skips advert position correction when difference is within epsilon", async () => {
    fakeMode.selfInfoAdvLat = 48_858900;
    fakeMode.selfInfoAdvLon = 2_294500;

    const handle = await connectMeshcoreDevice({
      accountId: "acct-advert-near",
      host: "127.0.0.1",
      port: 5000,
      advertLat: 48.858905,
      advertLon: 2.294505,
    });

    try {
      const conn = handle.connection as unknown as { setAdvertLatLongCalls: Array<{ lat: number; lon: number }> };
      expect(conn.setAdvertLatLongCalls).toHaveLength(0);
      const snapshot = readNodeStatusSnapshot()!;
      expect(snapshot.position).toEqual({ lat: 48.8589, lon: 2.2945 });
    } finally {
      await disconnectMeshcoreDevice("acct-advert-near");
    }
  });

  it("logs correction failures to console.error and keeps the connection", async () => {
    fakeMode.selfInfoAdvLat = 0;
    fakeMode.selfInfoAdvLon = 0;
    fakeMode.setAdvertLatLongShouldFail = true;

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const handle = await connectMeshcoreDevice({
      accountId: "acct-advert-fail",
      host: "127.0.0.1",
      port: 5000,
      advertLat: 10,
      advertLon: 20,
    });

    try {
      expect(handle.connected).toBe(true);
      const conn = handle.connection as unknown as {
        setAdvertLatLongCalls: Array<{ lat: number; lon: number }>;
      };
      expect(conn.setAdvertLatLongCalls).toHaveLength(1);
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining("failed to apply advertised position correction"),
      );
    } finally {
      consoleSpy.mockRestore();
      await disconnectMeshcoreDevice("acct-advert-fail");
    }
  });
});

describe("outbound DM target identity", () => {
  const PREFIX = "aabbccddeeff";
  const KEY_A = PREFIX + "aa".repeat(26);
  const KEY_B = PREFIX + "bb".repeat(26);
  const contact = (hex: string, advName: string) => ({
    publicKey: hexToBytes(hex),
    type: 0,
    flags: 0,
    outPathLen: 0,
    outPath: new Uint8Array(),
    advName,
    lastAdvert: 0,
    advLat: 0,
    advLon: 0,
    lastMod: 0,
  });

  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "meshcore-outbound-identity-"));
    setContactBookPathForTests(join(dir, "contacts.json"));
    resetContactBookForTests();
    rememberContact(contact(KEY_A, "A"), "default");
    rememberContact(contact(KEY_B, "B"), "default");
  });

  afterEach(() => {
    resetContactBookForTests();
    setContactBookPathForTests(undefined);
  });

  it("rejects an ambiguous abbreviation while exact full keys remain usable", () => {
    expect(() => nodeIdToPubkey(PREFIX, "default")).toThrow(/ambiguous/);
    expect(Array.from(nodeIdToPubkey(KEY_A, "default"))).toEqual(Array.from(hexToBytes(KEY_A)));

    const contacts = [contact(KEY_A, "A"), contact(KEY_B, "B")];
    expect(resolveContactByNodeId(contacts, KEY_A)?.advName).toBe("A");
    expect(resolveContactByNodeId(contacts, "!" + PREFIX)).toBeUndefined();
    expect(resolveContactByNodeId(contacts, "")).toBeUndefined();
  });
});

describe("channel labels on connect (#131)", () => {
  let statusDir: string;
  const PUBLIC_KEY_HEX = "8b3387e9c5cdea6ac9e5edbaa115cd72";
  const HASHTAG_TEST_HEX = "9cd8fcf22a47333b591d96a2b848b73f";
  const PRIVATE_HEX = "00112233445566778899aabbccddeeff";

  beforeEach(() => {
    fakeMode.mode = "full";
    fakeMode.selfInfoAdvLat = 0;
    fakeMode.selfInfoAdvLon = 0;
    fakeMode.setAdvertLatLongShouldFail = false;
    statusDir = mkdtempSync(join(tmpdir(), "meshcore-device-client-labels-"));
    setNodeStatusPathForTests(join(statusDir, "node-status.json"));
  });

  afterEach(() => {
    fakeMode.channelInfo = undefined;
    setNodeStatusPathForTests(undefined);
    resetNodeStatusStateForTests();
  });

  it("keeps only index, name and key class; no secret on the handle or in node status", async () => {
    fakeMode.channelInfo = (idx) => {
      const byIndex: Record<number, unknown> = {
        0: { channelIdx: 0, name: "Public", secret: hexToBytes(PUBLIC_KEY_HEX) },
        1: { channelIdx: 1, name: "#test", secret: Array.from(hexToBytes(HASHTAG_TEST_HEX)) },
        2: { channelIdx: 2, name: "zeros", secret: new Uint8Array(16) },
        3: { channelIdx: 3, name: "team", secret: hexToBytes(PRIVATE_HEX) },
      };
      return [byIndex[idx] ?? { channelIdx: idx, name: "", secret: new Uint8Array(16) }];
    };
    const handle = await connectMeshcoreDevice({
      accountId: "acct-labels",
      host: "127.0.0.1",
      port: 5000,
    });
    try {
      expect(handle.channels.slice(0, 4)).toEqual([
        { index: 0, name: "Public", keyClass: "public-key", access: "open" },
        { index: 1, name: "#test", keyClass: "hashtag", access: "open" },
        { index: 2, name: "zeros", keyClass: "zero-secret", access: "open" },
        { index: 3, name: "team", keyClass: "private", access: "private" },
      ]);
      for (const label of handle.channels) {
        expect(Object.keys(label).sort()).toEqual(["access", "index", "keyClass", "name"]);
      }
      const serialized = JSON.stringify(handle.channels);
      for (const hex of [PUBLIC_KEY_HEX, HASHTAG_TEST_HEX, PRIVATE_HEX]) {
        expect(serialized).not.toContain(hex);
      }
      const status = readFileSync(join(statusDir, "node-status.json"), "utf8");
      expect(status).not.toContain(PRIVATE_HEX);
      expect(status).not.toContain("secret");
    } finally {
      await disconnectMeshcoreDevice("acct-labels");
    }
  });

  it("does not crash on malformed channel replies and labels them unknown", async () => {
    fakeMode.channelInfo = (idx) => {
      const malformed: unknown[] = [
        { channelIdx: idx, name: 42, secret: "not-bytes" },
        { channelIdx: idx, name: "short", secret: [1, 2, 3] },
        { channelIdx: idx, name: "bad", secret: Array.from({ length: 16 }, () => 999) },
        { channelIdx: idx, name: "\u0000\u0007ok\u0000", secret: null },
        { channelIdx: idx, name: "long", secret: new Uint8Array(32).fill(7) },
      ];
      // A null reply first must be ignored, not thrown on.
      return [null, malformed[idx % malformed.length]];
    };
    const handle = await connectMeshcoreDevice({
      accountId: "acct-malformed",
      host: "127.0.0.1",
      port: 5000,
    });
    try {
      expect(handle.connected).toBe(true);
      expect(handle.channels).toHaveLength(8);
      expect(handle.channels.every((label) => label.keyClass === "unknown")).toBe(true);
      expect(handle.channels.every((label) => label.access === "unknown")).toBe(true);
      expect(handle.channels[0]?.name).toBe("");
      expect(handle.channels[3]?.name).toBe("ok");
    } finally {
      await disconnectMeshcoreDevice("acct-malformed");
    }
  });
});
