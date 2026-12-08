import { recordNodeTxCounter } from "./airtime-budget.js";

/**
 * Polls the node's radio stats (companion protocol GetStats, radio type) and
 * feeds the cumulative txAirSecs counter into the measured airtime ceiling.
 * The request is local to the companion link: it costs no airtime.
 *
 * Firmware without radio stats answers with an error or not at all; after a
 * few failures in a row the sampler stops and the ceiling simply stays off.
 * Never throws (gateway rule).
 */

type StatsConnection = {
  getStatsRadio?: () => Promise<{ data?: { txAirSecs?: unknown } } | undefined>;
};

export const NODE_AIRTIME_SAMPLE_INTERVAL_MS = 60_000;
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
        params.timeoutMs ?? SAMPLE_TIMEOUT_MS,
      );
      const tx = response?.data?.txAirSecs;
      if (typeof tx !== "number" || !Number.isFinite(tx)) {
        throw new Error("no txAirSecs in radio stats");
      }
      failures = 0;
      recordNodeTxCounter(accountId, tx, now());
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
