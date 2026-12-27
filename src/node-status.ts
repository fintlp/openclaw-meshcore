import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { bytesToHex } from "./protocol.js";
import { pluginStateDir } from "./state-dir.js";
import type { MeshcoreSelfInfo } from "./types.js";

/**
 * Live-ish node status snapshot persisted to disk so external agents can read
 * the gateway node's identity, radio parameters, and connection state without
 * probing the MeshCore node directly.
 *
 * Written at connect/handshake after SelfInfo is received and updated on
 * connect/disconnect/health-monitor-restart.
 */
export type NodeStatusSnapshot = {
  /** Advertised node name from SelfInfo. */
  name: string;
  /** Full 32-byte public key as 64 lowercase hex characters. */
  pubkey: string;
  /** Node type byte from SelfInfo. */
  type: number;
  /** Live radio parameters reported by the node. */
  radio: {
    freq: number;
    bw: number;
    sf: number;
    /** Coding rate. `raw` is the denominator as stored by firmware (e.g. 8).
     *  `resolved` is the human-readable fraction (e.g. "4/8"). */
    cr: { raw: number; resolved: string };
  };
  /** Current TX power. */
  txPower: number;
  /** Maximum TX power supported by the node. */
  maxTxPower: number;
  /** Whether the node requires manual contact addition. */
  manualAddContacts: number;
  /** Advertised position in decimal degrees. */
  position: { lat: number; lon: number };
  /** ISO 8601 timestamp when the snapshot was last fully refreshed from SelfInfo. */
  capturedAt: string;
  /** Current connection state. */
  connectionState: "connected" | "disconnected";
  /** ISO 8601 timestamp when the current connectionState began. */
  since: string;
  /** How many times the gateway monitor has been (re)started for this node. */
  reconnectCount: number;
  /** Reason for the most recent monitor restart, if known. */
  lastRestartReason?: string;
  /** ISO 8601 timestamp of the most recent monitor restart. */
  lastRestartAt?: string;
  /** Account this snapshot belongs to (omitted for the default account). */
  accountId?: string;
  /** Battery voltage in millivolts, if reported by the node. */
  batteryMv?: number;
  /** ISO 8601 timestamp of the most recent self-advert sent by the gateway. */
  lastAdvertAt?: string;
  /** Scope of the most recent self-advert ("zero-hop" or "flood"). */
  advertScope?: "zero-hop" | "flood";
  /**
   * The node's own counters as last reported over the companion link
   * (GetStats core, radio and packets). A current reading, refreshed about
   * every 5 minutes while connected; counters reset when the node reboots.
   */
  stats?: NodeStationStats;
  /** What the node says about its GPS, refreshed together with `stats`. Missing on firmware that does not tell it. */
  gps?: NodeGps;
};

export type NodeGps = {
  /** "none": the node has no GPS, or its firmware found none. */
  mode: "on" | "off" | "none";
  /** Decimal degrees, exact to about 10 m. Only while the GPS is on. */
  lat?: number;
  lon?: number;
  /** Metres. Missing until the first fix since the node started; the position is then the stored one. */
  altitude?: number;
  /** ISO 8601 time of this reading. */
  capturedAt: string;
};

/** Node counters from GetStats. Every group is optional: older firmware may lack some. */
export type NodeStationStats = {
  /** ISO 8601 time of this reading. */
  capturedAt: string;
  core?: {
    batteryMv: number;
    uptimeSecs: number;
    errors: number;
    queueLen: number;
  };
  radio?: {
    /** Noise floor in dBm. */
    noiseFloor: number;
    /** RSSI of the last received packet, dBm. */
    lastRssi: number;
    /** SNR of the last received packet, dB. */
    lastSnr: number;
    /** Cumulative transmit airtime since boot, seconds. */
    txAirSecs: number;
    /** Cumulative receive airtime since boot, seconds. */
    rxAirSecs: number;
  };
  packets?: {
    recv: number;
    sent: number;
    sentFlood: number;
    sentDirect: number;
    recvFlood: number;
    recvDirect: number;
    /** Missing on firmware that does not report it. */
    recvErrors?: number;
  };
};

function finiteIn(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
    ? value
    : undefined;
}

const U32 = 0xffff_ffff;

/**
 * Validate the raw meshcore.js stats payloads. A group is kept only when all
 * its required fields are numbers in the wire range; returns undefined when no
 * group survives. Values come from the local node, but are still checked.
 */
export function decodeNodeStationStats(
  raw: {
    core?: Record<string, unknown>;
    radio?: Record<string, unknown>;
    packets?: Record<string, unknown>;
  },
  nowMs: number,
): NodeStationStats | undefined {
  const out: NodeStationStats = { capturedAt: toIso(nowMs) };
  if (raw.core) {
    const batteryMv = finiteIn(raw.core.batteryMilliVolts, 0, 0xffff);
    const uptimeSecs = finiteIn(raw.core.uptimeSecs, 0, U32);
    const errors = finiteIn(raw.core.errors, 0, 0xffff);
    const queueLen = finiteIn(raw.core.queueLen, 0, 0xff);
    if (batteryMv !== undefined && uptimeSecs !== undefined && errors !== undefined && queueLen !== undefined) {
      out.core = { batteryMv, uptimeSecs, errors, queueLen };
    }
  }
  if (raw.radio) {
    const noiseFloor = finiteIn(raw.radio.noiseFloor, -32768, 32767);
    const lastRssi = finiteIn(raw.radio.lastRssi, -128, 127);
    const lastSnr = finiteIn(raw.radio.lastSnr, -32, 32);
    const txAirSecs = finiteIn(raw.radio.txAirSecs, 0, U32);
    const rxAirSecs = finiteIn(raw.radio.rxAirSecs, 0, U32);
    if (
      noiseFloor !== undefined &&
      lastRssi !== undefined &&
      lastSnr !== undefined &&
      txAirSecs !== undefined &&
      rxAirSecs !== undefined
    ) {
      out.radio = { noiseFloor, lastRssi, lastSnr, txAirSecs, rxAirSecs };
    }
  }
  if (raw.packets) {
    const recv = finiteIn(raw.packets.recv, 0, U32);
    const sent = finiteIn(raw.packets.sent, 0, U32);
    const sentFlood = finiteIn(raw.packets.nSentFlood, 0, U32);
    const sentDirect = finiteIn(raw.packets.nSentDirect, 0, U32);
    const recvFlood = finiteIn(raw.packets.nRecvFlood, 0, U32);
    const recvDirect = finiteIn(raw.packets.nRecvDirect, 0, U32);
    const recvErrors = finiteIn(raw.packets.nRecvErrors, 0, U32);
    if (
      recv !== undefined &&
      sent !== undefined &&
      sentFlood !== undefined &&
      sentDirect !== undefined &&
      recvFlood !== undefined &&
      recvDirect !== undefined
    ) {
      out.packets = { recv, sent, sentFlood, sentDirect, recvFlood, recvDirect };
      if (recvErrors !== undefined) out.packets.recvErrors = recvErrors;
    }
  }
  return out.core || out.radio || out.packets ? out : undefined;
}

let testNodeStatusPath: string | undefined;

/** @internal Test-only path override; avoids env-var races across parallel test files. */
export function setNodeStatusPathForTests(path: string | undefined): void {
  testNodeStatusPath = path;
}

function getNodeStatusPath(accountId?: string): string {
  if (testNodeStatusPath) {
    return testNodeStatusPath;
  }
  const base = `${pluginStateDir()}/meshcore-node-status`;
  // Default account keeps the plain filename for backwards compatibility;
  // named accounts get a scoped file.
  return accountId && accountId !== "default"
    ? `${base}.${accountId}.json`
    : `${base}.json`;
}

function atomicWriteJson(path: string, data: unknown): void {
  const tmpPath = `${path}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmpPath, path);
}

let writeFailureWarned = false;

/**
 * The status snapshot is diagnostics only. Its writers run inside meshcore.js
 * listener timers (disconnect) and connect paths, where a throw would be an
 * uncaught exception that makes OpenClaw exit the whole gateway. A failed
 * write (disk full, permissions, read-only volume) is logged once per process
 * and otherwise ignored.
 */
function bestEffortWriteJson(path: string, data: unknown): void {
  try {
    atomicWriteJson(path, data);
  } catch (error) {
    if (!writeFailureWarned) {
      writeFailureWarned = true;
      console.warn(
        `[meshcore] node-status write failed (${error instanceof Error ? error.message : String(error)}); continuing without updating ${path}`,
      );
    }
  }
}

function readSnapshot(accountId?: string): Partial<NodeStatusSnapshot> {
  try {
    return JSON.parse(
      readFileSync(getNodeStatusPath(accountId), "utf8"),
    ) as Partial<NodeStatusSnapshot>;
  } catch {
    return {};
  }
}

function toIso(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

/** Build a fresh snapshot from SelfInfo plus live operational fields. */
export function buildNodeStatusSnapshot(
  selfInfo: MeshcoreSelfInfo,
  ops: {
    connectionState: "connected" | "disconnected";
    since: number;
    reconnectCount: number;
    lastRestartReason?: string;
    lastRestartAt?: number;
    lastAdvertAt?: string;
    advertScope?: "zero-hop" | "flood";
  },
  accountId?: string,
  batteryMv?: number,
): NodeStatusSnapshot {
  const crDenominator = selfInfo.radioCr;
  return {
    name: selfInfo.name,
    pubkey: bytesToHex(selfInfo.publicKey).toLowerCase(),
    type: selfInfo.type,
    radio: {
      freq: selfInfo.radioFreq,
      bw: selfInfo.radioBw,
      sf: selfInfo.radioSf,
      cr: {
        raw: crDenominator,
        resolved: crDenominator > 0 ? `4/${crDenominator}` : "4/8",
      },
    },
    txPower: selfInfo.txPower,
    maxTxPower: selfInfo.maxTxPower,
    manualAddContacts: selfInfo.manualAddContacts,
    position: {
      lat: selfInfo.advLat / 1e6,
      lon: selfInfo.advLon / 1e6,
    },
    capturedAt: toIso(Date.now()),
    connectionState: ops.connectionState,
    since: toIso(ops.since),
    reconnectCount: ops.reconnectCount,
    lastRestartReason: ops.lastRestartReason,
    lastRestartAt: ops.lastRestartAt !== undefined ? toIso(ops.lastRestartAt) : undefined,
    lastAdvertAt: ops.lastAdvertAt,
    advertScope: ops.advertScope,
    accountId,
    batteryMv,
  };
}

/** Persist a full snapshot from SelfInfo. */
export function writeNodeStatusSnapshot(
  selfInfo: MeshcoreSelfInfo,
  ops: {
    connectionState: "connected" | "disconnected";
    since: number;
    reconnectCount: number;
    lastRestartReason?: string;
    lastRestartAt?: number;
  },
  accountId?: string,
  batteryMv?: number,
): void {
  const prior = readSnapshot(accountId);
  const snapshot = buildNodeStatusSnapshot(selfInfo, {
    ...ops,
    lastAdvertAt: prior.lastAdvertAt,
    advertScope: prior.advertScope,
  }, accountId, batteryMv);
  // Keep the last station statistics (they carry their own capturedAt) until
  // the next reading replaces them.
  if (prior.stats !== undefined) {
    snapshot.stats = prior.stats;
  }
  if (prior.gps !== undefined) {
    snapshot.gps = prior.gps;
  }
  bestEffortWriteJson(getNodeStatusPath(accountId), snapshot);
}

/** Update only the live operational fields, preserving SelfInfo data. */
export function updateNodeStatusOps(
  ops: Partial<
    Pick<
      NodeStatusSnapshot,
      | "connectionState"
      | "since"
      | "reconnectCount"
      | "lastRestartReason"
      | "lastRestartAt"
      | "lastAdvertAt"
      | "advertScope"
      | "batteryMv"
    >
  >,
  accountId?: string,
): void {
  const current = readSnapshot(accountId);
  const next: Partial<NodeStatusSnapshot> = { ...current };
  if (ops.connectionState !== undefined) next.connectionState = ops.connectionState;
  if (ops.since !== undefined) next.since = ops.since;
  if (ops.reconnectCount !== undefined) next.reconnectCount = ops.reconnectCount;
  if (ops.lastRestartReason !== undefined) next.lastRestartReason = ops.lastRestartReason;
  if (ops.lastRestartAt !== undefined) next.lastRestartAt = ops.lastRestartAt;
  if (ops.lastAdvertAt !== undefined) next.lastAdvertAt = ops.lastAdvertAt;
  if (ops.advertScope !== undefined) next.advertScope = ops.advertScope;
  if (ops.batteryMv !== undefined) next.batteryMv = ops.batteryMv;
  bestEffortWriteJson(getNodeStatusPath(accountId), next);
}

/**
 * Store the latest station statistics. Skipped while no SelfInfo snapshot
 * exists yet (the file would otherwise hold stats without identity). When the
 * reading carries a battery value it also refreshes `batteryMv`.
 */
export function updateNodeStationStats(stats: NodeStationStats, accountId?: string): void {
  const current = readSnapshot(accountId);
  if (current.pubkey === undefined) {
    return;
  }
  const next: Partial<NodeStatusSnapshot> = { ...current, stats };
  if (stats.core) next.batteryMv = stats.core.batteryMv;
  bestEffortWriteJson(getNodeStatusPath(accountId), next);
}

/** Store what the node says about its GPS. Skipped while no SelfInfo snapshot exists yet. */
export function updateNodeGps(gps: NodeGps, accountId?: string): void {
  const current = readSnapshot(accountId);
  if (current.pubkey !== undefined) {
    bestEffortWriteJson(getNodeStatusPath(accountId), { ...current, gps });
  }
}

/** @internal Read the persisted snapshot for tests/debugging. */
export function readNodeStatusSnapshot(accountId?: string): NodeStatusSnapshot | undefined {
  const data = readSnapshot(accountId);
  if (data.pubkey === undefined) {
    return undefined;
  }
  return data as NodeStatusSnapshot;
}

/** @internal Reset the test path only; does not delete the persisted file. */
export function resetNodeStatusStateForTests(): void {
  testNodeStatusPath = undefined;
  writeFailureWarned = false;
}
