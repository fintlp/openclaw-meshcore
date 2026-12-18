/**
 * Opt-in public station stats (`publicStats`, default off).
 *
 * A DM whose whole body is exactly "!stats" gets one short, fixed reply from
 * the plugin itself: stations that advertised in the last 24 hours, node uptime, the
 * node's own transmit airtime and its battery voltage. No agent turn, no
 * model, no pairing challenge, no durable row. The reply never contains names,
 * keys, positions or the contact list.
 *
 * Companion firmware answers a remote telemetry request with battery voltage
 * at most and has no remote status reply, so this fills that gap for
 * community members. Meshtastic firmware answers device-metrics and
 * LocalStats requests itself, so openclaw-meshtastic has no counterpart.
 *
 * Containment: the sender must have a validated unique full-key identity,
 * the normal DM policy must not drop it (pairing and open answer, allowlist
 * and disabled stay silent for unknown senders), one reply per sender per
 * cooldown, and a small account budget. The reply still goes through the
 * normal send path, so the account send limit and the airtime budget apply.
 */
import { getContactBookEntries } from "./contact-book.js";
import { getNodeAirtime, NODE_AIRTIME_MAX_AGE_MS } from "./airtime-budget.js";
import { readNodeStatusSnapshot } from "./node-status.js";
import { bytesToHex } from "./protocol.js";

export const PUBLIC_STATS_COMMAND = "!stats";
/** One reply per sender per 10 minutes. */
export const PUBLIC_STATS_SENDER_COOLDOWN_MS = 10 * 60_000;
/** At most 3 replies per account per 10 minutes, across all senders. */
export const PUBLIC_STATS_ACCOUNT_MAX = 3;
export const PUBLIC_STATS_ACCOUNT_WINDOW_MS = 10 * 60_000;
const MAX_TRACKED_SENDERS = 256;
const DAY_S = 86_400;

export function isPublicStatsRequest(rawBody: string, isGroup: boolean): boolean {
  return !isGroup && rawBody.trim().toLowerCase() === PUBLIC_STATS_COMMAND;
}

type AccountState = { replies: number[]; lastBySender: Map<string, number> };
const accounts = new Map<string, AccountState>();

export type PublicStatsReservation =
  | { ok: true; release: () => void }
  | { ok: false; reason: "cooldown" | "budget" };

/** Reserve a reply slot synchronously, before any await. */
export function reservePublicStatsReply(params: {
  accountId: string;
  senderNodeId: string;
  nowMs?: number;
}): PublicStatsReservation {
  const now = params.nowMs ?? Date.now();
  let state = accounts.get(params.accountId);
  if (!state) {
    state = { replies: [], lastBySender: new Map() };
    accounts.set(params.accountId, state);
  }
  const last = state.lastBySender.get(params.senderNodeId);
  if (last !== undefined && now - last < PUBLIC_STATS_SENDER_COOLDOWN_MS) {
    return { ok: false, reason: "cooldown" };
  }
  state.replies = state.replies.filter((at) => at > now - PUBLIC_STATS_ACCOUNT_WINDOW_MS);
  if (state.replies.length >= PUBLIC_STATS_ACCOUNT_MAX) {
    return { ok: false, reason: "budget" };
  }
  state.replies.push(now);
  if (!state.lastBySender.has(params.senderNodeId) && state.lastBySender.size >= MAX_TRACKED_SENDERS) {
    const oldest = state.lastBySender.keys().next().value as string | undefined;
    if (oldest !== undefined) state.lastBySender.delete(oldest);
  }
  state.lastBySender.delete(params.senderNodeId);
  state.lastBySender.set(params.senderNodeId, now);
  const captured = state;
  // A failed send gives the account slot back; the sender cooldown stays, so
  // a failing radio is not retried by the same sender in a loop.
  return {
    ok: true,
    release: () => {
      const index = captured.replies.lastIndexOf(now);
      if (index >= 0) captured.replies.splice(index, 1);
    },
  };
}

function formatUptime(secs: number): string {
  const days = Math.floor(secs / DAY_S);
  const hours = Math.floor((secs % DAY_S) / 3600);
  if (days > 0) return `${days}d${hours}h`;
  const minutes = Math.floor((secs % 3600) / 60);
  return hours > 0 ? `${hours}h${minutes}m` : `${minutes}m`;
}

/**
 * The reply text: counts and the gateway node's own values only. Fields
 * without a current value are left out. Always fits one packet.
 */
export function buildPublicStatsReply(accountId: string, nowMs = Date.now()): string {
  const parts = ["stats"];
  const snapshot = readNodeStatusSnapshot(accountId);
  const selfKey = snapshot?.pubkey?.toLowerCase();
  const nowS = Math.floor(nowMs / 1000);
  try {
    // lastHeardAt is refreshed for every contact by the node contact sync,
    // so it does not mean "heard". lastAdvert is the station's own advert
    // time (sender clock): count stations that advertised in the last 24 h,
    // ignoring times in the future.
    const advertised = getContactBookEntries(accountId).filter((entry) => {
      const key = bytesToHex(entry.publicKey).toLowerCase();
      return (
        key !== selfKey &&
        entry.lastAdvert > 0 &&
        entry.lastAdvert <= nowS + 300 &&
        nowS - entry.lastAdvert <= DAY_S
      );
    }).length;
    parts.push(`adv24h:${advertised}`);
  } catch {
    // Contact book unavailable: leave the count out rather than guess.
  }
  const uptime = snapshot?.stats?.core?.uptimeSecs;
  if (typeof uptime === "number" && Number.isFinite(uptime) && uptime >= 0) {
    parts.push(`up:${formatUptime(uptime)}`);
  }
  const airtime = getNodeAirtime(accountId);
  if (
    airtime?.txPercent !== undefined &&
    nowMs - airtime.at <= NODE_AIRTIME_MAX_AGE_MS
  ) {
    parts.push(`txair:${airtime.txPercent.toFixed(1)}%`);
  }
  const batteryMv = snapshot?.stats?.core?.batteryMv ?? snapshot?.batteryMv;
  if (typeof batteryMv === "number" && Number.isFinite(batteryMv) && batteryMv > 0) {
    parts.push(`bat:${(batteryMv / 1000).toFixed(2)}V`);
  }
  return parts.join(" ");
}

export function resetPublicStatsForTests(): void {
  accounts.clear();
}
