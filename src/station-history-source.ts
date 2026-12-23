import { buildDashboardAccount, type DashboardAccountInput } from "./dashboard.js";
import type { StationHistorySample } from "./station-history.js";

/** The node's counters are read about every 5 minutes while connected; older ones are left out. */
const STATS_MAX_AGE_MS = 2 * 3_600_000;

/** The numbers saved per hour. Same source as the dashboard, so both always agree. Counts and own node only. */
export function collectStationHistory(input: DashboardAccountInput, nowMs: number): StationHistorySample | undefined {
  const account = buildDashboardAccount(input, 1, nowMs);
  if (!account.selfId) {
    return undefined; // the node has not told us anything yet
  }
  const { stations, own, airtime } = account;
  const statsAt = own?.statsAt ? Date.parse(own.statsAt) : NaN;
  const fresh = own && nowMs - statsAt <= STATS_MAX_AGE_MS ? own : undefined;
  const packets = fresh?.packets;
  return {
    gauges: {
      known: stations.total,
      heard1h: stations.heard1h,
      heard24h: stations.heard24h,
      repeaters24h: stations.byRole24h.repeater ?? 0,
      channelPercent: airtime.channelPercent,
      txPercent: airtime.nodeTxPercent,
      noiseFloorDbm: fresh?.noiseFloor,
      batteryMv: fresh?.batteryMv,
      // A gauge, not a counter: it goes on counting when the node restarts.
      linkRestarts: own?.reconnectCount,
    },
    // recv counts good packets only, so add the errors: rx means the same in both mesh plugins.
    counters: {
      rx: packets?.recvErrors === undefined ? undefined : packets.recv + packets.recvErrors,
      rxBad: packets?.recvErrors,
      tx: packets?.sent,
    },
    uptimeS: fresh?.uptimeSeconds,
  };
}
