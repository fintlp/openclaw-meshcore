import { recordNodeTxCounter } from "./airtime-budget.js";
import { decodeNodeStationStats, type NodeStationStats } from "./node-status.js";

/**
 * Polls the node's radio stats (companion protocol GetStats, radio type) and
 * feeds the cumulative txAirSecs counter into the measured airtime ceiling.
 * The request is local to the companion link: it costs no airtime.
 *
 * Firmware without radio stats answers with an error or not at all; after a
 * few failures in a row the sampler stops and the ceiling simply stays off.
 * Never throws (gateway rule).
 *
 * Station statistics (read only): when `onStationStats` is given, every
 * `statsEvery`-th successful sample (and the first one) also asks the node for
 * its core and packet counters, one request after the other, and hands the
 * decoded set to the callback. Those requests are local too (no airtime). If
 * core or packet stats fail three times in a row they are no longer asked for
 * on this connection; radio stats keep flowing.
 */

type StatsResponse = { data?: Record<string, unknown> } | undefined;

type StatsConnection = {
  getStatsRadio?: () => Promise<StatsResponse>;
  getStatsCore?: () => Promise<StatsResponse>;
  getStatsPackets?: () => Promise<StatsResponse>;
};

export const NODE_AIRTIME_SAMPLE_INTERVAL_MS = 60_000;
/** Station statistics are refreshed every fifth radio sample (5 min by default). */
export const NODE_STATION_STATS_EVERY = 5;
const SAMPLE_TIMEOUT_MS = 5_000;
const MAX_CONSECUTIVE_FAILURES = 3;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout (${timeoutMs}ms)`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function startNodeAirtimeSampler(params: {
  connection: StatsConnection;
  accountId: string;
  log?: (line: string) => void;
  intervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
  /** Receives the node's own counters; must not throw (errors are swallowed). */
  onStationStats?: (stats: NodeStationStats) => void;
  /** Further local questions to the node, asked after the counters so that they never overlap with them. */
  afterStationStats?: () => Promise<void>;
  statsEvery?: number;
}): () => void {
  const { connection, accountId } = params;
  if (typeof connection.getStatsRadio !== "function") {
    return () => undefined;
  }
  const now = params.now ?? Date.now;
  let failures = 0;
  let stopped = false;
  let inFlight = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let radioSuccesses = 0;
  // Counted per stats type: firmware that lacks one group must not keep the
  // other alive (or be kept asked) by resetting a shared counter.
  const extraFailures = { core: 0, packets: 0 };
  const timeoutMs = params.timeoutMs ?? SAMPLE_TIMEOUT_MS;
  const statsEvery = Math.max(1, Math.floor(params.statsEvery ?? NODE_STATION_STATS_EVERY));

  const askExtra = async (
    kind: keyof typeof extraFailures,
    fn: (() => Promise<StatsResponse>) | undefined,
  ): Promise<Record<string, unknown> | undefined> => {
    if (typeof fn !== "function" || extraFailures[kind] >= MAX_CONSECUTIVE_FAILURES) {
      return undefined;
    }
    try {
      const response = await withTimeout(Promise.resolve().then(() => fn.call(connection)), timeoutMs);
      const data = response?.data;
      if (!data || typeof data !== "object") {
        throw new Error("empty stats response");
      }
      extraFailures[kind] = 0;
      return data;
    } catch {
      extraFailures[kind] += 1;
      return undefined;
    }
  };

  const reportStationStats = async (radio: Record<string, unknown>) => {
    if (!params.onStationStats) {
      return;
    }
    const core = await askExtra("core", connection.getStatsCore);
    if (stopped) {
      return;
    }
    const packets = await askExtra("packets", connection.getStatsPackets);
    if (stopped) {
      return;
    }
    const stats = decodeNodeStationStats({ radio, core, packets }, now());
    if (stats) {
      try {
        params.onStationStats(stats);
      } catch {
        // Diagnostics only.
      }
    }
    await params.afterStationStats?.().catch(() => undefined);
  };

  const stop = () => {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const sample = async () => {
    if (stopped || inFlight) {
      return;
    }
    inFlight = true;
    try {
      const response = await withTimeout(
        Promise.resolve().then(() => connection.getStatsRadio!()),
        timeoutMs,
      );
      const tx = response?.data?.txAirSecs;
      if (typeof tx !== "number" || !Number.isFinite(tx)) {
        throw new Error("no txAirSecs in radio stats");
      }
      failures = 0;
      recordNodeTxCounter(accountId, tx, now());
      radioSuccesses += 1;
      if (params.onStationStats && (radioSuccesses - 1) % statsEvery === 0) {
        await reportStationStats(response!.data!);
      }
    } catch (err) {
      failures += 1;
      if (failures >= MAX_CONSECUTIVE_FAILURES && !stopped) {
        stop();
        params.log?.(
          `[${accountId}] meshcore node radio stats unavailable (${err instanceof Error ? err.message : String(err)}); ` +
            "measured airtime ceiling off for this connection, the bot's own airtime budget still applies",
        );
      }
    } finally {
      inFlight = false;
    }
  };

  void sample().catch(() => undefined);
  timer = setInterval(() => {
    void sample().catch(() => undefined);
  }, params.intervalMs ?? NODE_AIRTIME_SAMPLE_INTERVAL_MS);
  timer.unref?.();
  return stop;
}
