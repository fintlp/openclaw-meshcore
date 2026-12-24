/**
 * How many packets of each kind the node reported in the last 24 hours, for
 * the dashboard feed. Counts only, in memory: no sender, no channel and no
 * content. A restart of the gateway starts again. Nothing here can transmit.
 */

export type PacketKind = "text" | "position" | "telemetry" | "name" | "request" | "confirmation" | "path" | "other" | "hidden";

export type PacketKinds = {
  /** Seconds that the counts cover, at most one day. */
  sinceS: number;
  counts: Partial<Record<PacketKind, number>>;
};

const HOUR_MS = 3_600_000;
const HOURS = 24;

type Tally = { startedMs: number; hours: Map<number, Map<PacketKind, number>> };

const tallies = new Map<string, Tally>();

/** By payload type, the four bits after the route type in the first byte of a packet. */
const KIND_BY_PAYLOAD: Record<number, PacketKind> = {
  0: "request", // REQ
  1: "request", // RESPONSE
  2: "text", // TXT_MSG
  3: "confirmation", // ACK
  4: "name", // ADVERT
  5: "text", // GRP_TXT
  7: "request", // ANON_REQ
  8: "path", // PATH
  9: "path", // TRACE
};

/** What a packet from the receive log of the node carries, or undefined when it is cut off. */
export function packetKindOf(raw: unknown): PacketKind | undefined {
  if (!(raw instanceof Uint8Array) || raw.length < 2) return undefined;
  return KIND_BY_PAYLOAD[(raw[0]! >> 2) & 0x0f] ?? "other";
}

export function countPacket(accountId: string, kind: PacketKind, nowMs: number = Date.now()): void {
  let tally = tallies.get(accountId);
  if (!tally) {
    tally = { startedMs: nowMs, hours: new Map() };
    tallies.set(accountId, tally);
  }
  const hour = Math.floor(nowMs / HOUR_MS);
  let counts = tally.hours.get(hour);
  if (!counts) {
    counts = new Map();
    tally.hours.set(hour, counts);
    for (const old of tally.hours.keys()) {
      if (old <= hour - HOURS) tally.hours.delete(old);
    }
  }
  counts.set(kind, (counts.get(kind) ?? 0) + 1);
}

/** The counts of the last 24 hours, or undefined while there are none. */
export function packetKinds(accountId: string, nowMs: number = Date.now()): PacketKinds | undefined {
  const tally = tallies.get(accountId);
  if (!tally) return undefined;
  const oldest = Math.floor(nowMs / HOUR_MS) - HOURS;
  const total: PacketKinds["counts"] = {};
  for (const [hour, counts] of tally.hours) {
    if (hour <= oldest) continue;
    for (const [kind, count] of counts) total[kind] = (total[kind] ?? 0) + count;
  }
  if (Object.keys(total).length === 0) return undefined;
  return { sinceS: Math.max(0, Math.round(Math.min(nowMs - tally.startedMs, HOURS * HOUR_MS) / 1000)), counts: total };
}

/** @internal */
export function resetPacketKindsForTests(): void {
  tallies.clear();
}
