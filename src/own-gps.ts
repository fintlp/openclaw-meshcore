import { bytesToHex } from "./protocol.js";
import type { NodeGps } from "./node-status.js";

/**
 * What the own node says about its GPS. Two questions on the companion link:
 * whether the GPS is switched on (custom variables), and its position
 * (telemetry of the node itself). The node answers both without sending
 * anything on air. It does not tell satellites, speed or direction.
 */

const CMD_SEND_TELEMETRY_REQ = 39;
const CMD_GET_CUSTOM_VARS = 40;
const RESP_CODE_CUSTOM_VARS = 21;
const PUSH_CODE_TELEMETRY = 0x8b;

const LPP_GPS = 136;
/** Bytes per value in the Cayenne LPP format, for the types that the firmware can put before the position. */
const LPP_SIZES: Record<number, number> = {
  0: 1, 1: 1, 2: 2, 3: 2, 100: 4, 101: 2, 102: 1, 103: 2, 104: 1, 113: 6, 115: 2, 116: 2, 117: 2, 118: 4,
  120: 1, 121: 2, 125: 2, 128: 2, 130: 4, 131: 4, 132: 2, 133: 4, 134: 6, 135: 3, [LPP_GPS]: 9, 142: 1,
};

type GpsConnection = {
  on(event: "rx", listener: (frame: Uint8Array) => void): unknown;
  off(event: "rx", listener: (frame: Uint8Array) => void): unknown;
  sendToRadioFrame(frame: Uint8Array): Promise<void>;
};

/** "gps:1,other:0" from the node. Missing when it has no such setting, so no GPS. */
export function parseGpsSetting(frame: Uint8Array): NodeGps["mode"] {
  const text = new TextDecoder().decode(frame.subarray(1));
  const value = text.split(",").find((part) => part.trim().startsWith("gps:"))?.split(":")[1]?.trim();
  return value === "1" ? "on" : value === "0" ? "off" : "none";
}

/**
 * The position in the telemetry of the own node. An altitude of exactly 0 is
 * how the firmware says that there was no fix since the start. The position is
 * then the one stored in the node.
 */
export function parseGpsTelemetry(frame: Uint8Array): Omit<NodeGps, "mode" | "capturedAt"> | undefined {
  const int24 = (at: number) => ((frame[at]! << 24) | (frame[at + 1]! << 16) | (frame[at + 2]! << 8)) >> 8;
  let at = 8; // code, reserved byte, first 6 bytes of the public key
  while (at + 2 <= frame.length) {
    const type = frame[at + 1]!;
    const size = LPP_SIZES[type];
    if (size === undefined || at + 2 + size > frame.length) {
      return undefined;
    }
    if (type === LPP_GPS) {
      const [lat, lon, altitude] = [int24(at + 2) / 1e4, int24(at + 5) / 1e4, int24(at + 8) / 100];
      if (Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) {
        return undefined;
      }
      return { lat, lon, ...(altitude !== 0 ? { altitude } : {}) };
    }
    at += 2 + size;
  }
  return undefined;
}

/** Send one frame and wait for the answer that fits. Rejects after the timeout and always removes its listener. */
function ask(
  connection: GpsConnection,
  question: number[],
  fits: (frame: Uint8Array) => boolean,
  timeoutMs: number,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error, frame?: Uint8Array) => {
      clearTimeout(timer);
      connection.off("rx", onRx);
      if (frame) resolve(frame);
      else reject(error);
    };
    const onRx = (raw: Uint8Array) => {
      const frame = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      if (fits(frame)) finish(undefined, frame);
    };
    const timer = setTimeout(() => finish(new Error(`timeout (${timeoutMs}ms)`)), timeoutMs);
    connection.on("rx", onRx);
    Promise.resolve()
      .then(() => connection.sendToRadioFrame(new Uint8Array(question)))
      .catch((error: unknown) => finish(error instanceof Error ? error : new Error(String(error))));
  });
}

/** Whether the GPS is on. Asked once per connection. */
export async function askGpsSetting(connection: GpsConnection, timeoutMs: number): Promise<NodeGps["mode"]> {
  return parseGpsSetting(await ask(connection, [CMD_GET_CUSTOM_VARS], (frame) => frame[0] === RESP_CODE_CUSTOM_VARS, timeoutMs));
}

/** The position as the node knows it now. */
export async function askGpsPosition(
  connection: GpsConnection,
  publicKey: Uint8Array,
  timeoutMs: number,
): Promise<ReturnType<typeof parseGpsTelemetry>> {
  const own = bytesToHex(publicKey.subarray(0, 6));
  // The same code brings the telemetry of other nodes, so the key must be the own one.
  const answer = await ask(
    connection,
    [CMD_SEND_TELEMETRY_REQ, 0, 0, 0],
    (frame) => frame[0] === PUSH_CODE_TELEMETRY && bytesToHex(frame.subarray(2, 8)) === own,
    timeoutMs,
  );
  return parseGpsTelemetry(answer);
}

/**
 * One reader per connection, called after each reading of the node's counters.
 * Firmware without these questions does not answer, or answers with an error;
 * after three failures in a row nothing is asked any more on this connection.
 * Never rejects (gateway rule).
 */
export function createOwnGpsReader(params: {
  connection: GpsConnection;
  publicKey: Uint8Array | undefined;
  onGps: (gps: NodeGps) => void;
  timeoutMs?: number;
  now?: () => number;
}): () => Promise<void> {
  const { connection, publicKey, onGps } = params;
  const timeoutMs = params.timeoutMs ?? 5_000;
  let mode: NodeGps["mode"] | undefined;
  let failures = 0;
  return async () => {
    if (!publicKey || failures >= 3) {
      return;
    }
    try {
      mode ??= await askGpsSetting(connection, timeoutMs);
      const place = mode === "on" ? await askGpsPosition(connection, publicKey, timeoutMs) : undefined;
      failures = 0;
      onGps({ mode, ...place, capturedAt: new Date((params.now ?? Date.now)()).toISOString() });
    } catch {
      failures += 1;
    }
  };
}
