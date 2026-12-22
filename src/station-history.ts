import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pluginStateDir, STATION_HISTORY_BASENAME } from "./state-dir.js";

/**
 * Station history: one small line of numbers per hour, so an owner can ask
 * how the mesh changed over days or weeks. Off by default.
 *
 * Privacy: counts and own-radio readings only. No station names, ids, keys,
 * positions or message text. Nothing here can transmit on the mesh.
 *
 * This file is the same in openclaw-meshtastic and openclaw-meshcore. What
 * differs per network lives in station-history-source.ts.
 */
export type StationHistorySample = {
  /** Readings that stand for this moment, such as stations heard or noise floor. */
  gauges: Record<string, number | undefined>;
  /** Totals since the radio started. They fall back when the radio reboots. */
  counters?: Record<string, number | undefined>;
  /** Seconds since the radio started, to tell a reboot from a normal step. */
  uptimeS?: number;
};

export type StationHistoryRow = {
  /** ISO 8601 time of the sample. */
  ts: string;
  gauges: Record<string, number>;
  counters?: Record<string, number>;
  uptimeS?: number;
};

export type StationHistoryDay = {
  /** UTC date, YYYY-MM-DD. */
  date: string;
  /** Hourly samples that day. Fewer than 24 means the gateway or the radio link was down for a while. */
  samples: number;
  gauges: Record<string, { min: number; median: number; max: number }>;
  /** What the radio counted that day, with reboots taken into account. */
  counters: Record<string, number>;
};

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** How often the sampler looks whether this hour already has a line. */
export const STATION_HISTORY_TICK_MS = 5 * 60_000;
/** Counter steps across a longer gap cannot be assigned to a day and are left out. */
const MAX_COUNTER_GAP_MS = 6 * HOUR_MS;
export const STATION_HISTORY_MAX_DAYS = 365;
const MAX_KEYS = 32;

let testPath: string | undefined;

/** @internal Test-only path override; avoids env-var races across parallel test files. */
export function setStationHistoryPathForTests(path: string | undefined): void {
  testPath = path;
  cache.clear();
}

export function getStationHistoryPath(accountId?: string): string {
  if (testPath) {
    return testPath;
  }
  const base = join(pluginStateDir(), STATION_HISTORY_BASENAME);
  return accountId && accountId !== "default" ? `${base}.${accountId}.jsonl` : `${base}.jsonl`;
}

/** Days to keep; 0 is off. Anything that is not a sensible number counts as off. */
export function resolveStationHistoryDays(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 1
    ? Math.min(STATION_HISTORY_MAX_DAYS, Math.floor(raw))
    : 0;
}

function finiteOnly(values: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (values && typeof values === "object" && !Array.isArray(values)) {
    for (const [key, value] of Object.entries(values).slice(0, MAX_KEYS)) {
      if (typeof value === "number" && Number.isFinite(value)) {
        out[key] = value;
      }
    }
  }
  return out;
}

function parseRow(line: string): StationHistoryRow | undefined {
  try {
    const raw = JSON.parse(line) as Record<string, unknown>;
    if (typeof raw?.ts !== "string" || !Number.isFinite(Date.parse(raw.ts))) {
      return undefined;
    }
    const row: StationHistoryRow = { ts: raw.ts, gauges: finiteOnly(raw.gauges) };
    if (raw.counters) row.counters = finiteOnly(raw.counters);
    if (typeof raw.uptimeS === "number" && Number.isFinite(raw.uptimeS)) row.uptimeS = raw.uptimeS;
    return row;
  } catch {
    return undefined; // a torn last line after a power cut
  }
}

export function readStationHistory(accountId?: string): StationHistoryRow[] {
  let text: string;
  try {
    text = readFileSync(getStationHistoryPath(accountId), "utf8");
  } catch {
    return [];
  }
  const rows: StationHistoryRow[] = [];
  for (const line of text.split("\n")) {
    const row = line ? parseRow(line) : undefined;
    if (row) rows.push(row);
  }
  return rows.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

/** Drop lines older than the retention and broken lines. Atomic: temp file plus rename. */
export function pruneStationHistory(accountId: string | undefined, retentionDays: number, nowMs = Date.now()): void {
  const path = getStationHistoryPath(accountId);
  let before: string;
  try {
    before = readFileSync(path, "utf8");
  } catch {
    return;
  }
  const cutoff = nowMs - retentionDays * DAY_MS;
  const kept = before.split("\n").filter((line) => {
    const row = line ? parseRow(line) : undefined;
    return row !== undefined && Date.parse(row.ts) >= cutoff;
  });
  const after = kept.length ? `${kept.join("\n")}\n` : "";
  if (after === before) {
    return;
  }
  const tmpPath = `${path}.tmp`;
  writeFileSync(tmpPath, after, { mode: 0o600 });
  renameSync(tmpPath, path);
}

/** Append this hour's line unless it exists already. Returns true when a line was written. */
export function recordStationHistory(
  accountId: string | undefined,
  retentionDays: number,
  collect: (nowMs: number) => StationHistorySample | undefined,
  nowMs = Date.now(),
): boolean {
  // Look at all lines, not only the last: one written while the clock was wrong can lie in the future.
  const hour = Math.floor(nowMs / HOUR_MS);
  if (readStationHistory(accountId).some((row) => Math.floor(Date.parse(row.ts) / HOUR_MS) === hour)) {
    return false;
  }
  const sample = collect(nowMs);
  if (!sample) {
    return false;
  }
  const row: StationHistoryRow = { ts: new Date(nowMs).toISOString(), gauges: finiteOnly(sample.gauges) };
  const counters = finiteOnly(sample.counters);
  if (Object.keys(counters).length > 0) row.counters = counters;
  if (sample.uptimeS !== undefined && Number.isFinite(sample.uptimeS)) row.uptimeS = sample.uptimeS;
  pruneStationHistory(accountId, retentionDays, nowMs);
  const path = getStationHistoryPath(accountId);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  return true;
}

function median(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** One entry per UTC day with samples, oldest first, for the last `days` days including today. */
export function summarizeStationHistory(rows: StationHistoryRow[], days: number, nowMs = Date.now()): StationHistoryDay[] {
  const firstDay = Math.floor(nowMs / DAY_MS) - Math.max(1, Math.floor(days)) + 1;
  const byDay = new Map<string, { samples: number; gauges: Map<string, number[]>; counters: Record<string, number> }>();
  let prev: StationHistoryRow | undefined;
  for (const row of rows) {
    const t = Date.parse(row.ts);
    if (t > nowMs + HOUR_MS) {
      continue; // written while the clock was wrong
    }
    if (Math.floor(t / DAY_MS) >= firstDay) {
      const date = new Date(t).toISOString().slice(0, 10);
      const day = byDay.get(date) ?? { samples: 0, gauges: new Map<string, number[]>(), counters: {} };
      byDay.set(date, day);
      day.samples += 1;
      for (const [key, value] of Object.entries(row.gauges)) {
        const list = day.gauges.get(key) ?? [];
        list.push(value);
        day.gauges.set(key, list);
      }
      if (prev?.counters && row.counters && t - Date.parse(prev.ts) <= MAX_COUNTER_GAP_MS) {
        const rebooted =
          (row.uptimeS !== undefined && prev.uptimeS !== undefined && row.uptimeS < prev.uptimeS) ||
          Object.entries(row.counters).some(([key, value]) => value < (prev?.counters?.[key] ?? 0));
        for (const [key, value] of Object.entries(row.counters)) {
          const from = rebooted ? 0 : prev.counters[key];
          if (from !== undefined) {
            day.counters[key] = (day.counters[key] ?? 0) + (value - from);
          }
        }
      }
    }
    prev = row;
  }
  return [...byDay.entries()].map(([date, day]) => ({
    date,
    samples: day.samples,
    gauges: Object.fromEntries(
      [...day.gauges.entries()].map(([key, list]) => {
        const sorted = [...list].sort((a, b) => a - b);
        return [key, { min: round2(sorted[0]!), median: round2(median(sorted)), max: round2(sorted.at(-1)!) }];
      }),
    ),
    counters: day.counters,
  }));
}

type CacheEntry = { mtimeMs: number; size: number; days: number; today: number; value: StationHistoryDay[] };
const cache = new Map<string, CacheEntry>();
const CACHE_MAX = 32;

/** Daily summary for the dashboard feed. Parsed once per change of the file, so a pinned widget stays cheap. */
export function stationHistoryDays(accountId: string | undefined, days: number, nowMs = Date.now()): StationHistoryDay[] {
  const path = getStationHistoryPath(accountId);
  const today = Math.floor(nowMs / DAY_MS);
  let stat: { mtimeMs: number; size: number };
  try {
    stat = statSync(path);
  } catch {
    return [];
  }
  const hit = cache.get(path);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size && hit.days === days && hit.today === today) {
    return hit.value;
  }
  const value = summarizeStationHistory(readStationHistory(accountId), days, nowMs);
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, days, today, value });
  return value;
}

/**
 * Sample once per hour while the radio link is up. Returns the stop function.
 *
 * The first look comes one tick after the start, so the station list the radio
 * hands over on connect is complete. Every error stays in here: a throw in a
 * timer is an uncaught exception, and OpenClaw exits the whole gateway on that.
 */
export function startStationHistory(opts: {
  accountId: string;
  retentionDays: number;
  collect: (nowMs: number) => StationHistorySample | undefined;
  log: (line: string) => void;
}): () => void {
  if (opts.retentionDays <= 0) {
    return () => {};
  }
  let warned = false;
  const timer = setInterval(() => {
    try {
      recordStationHistory(opts.accountId, opts.retentionDays, opts.collect);
      warned = false;
    } catch (err) {
      if (!warned) {
        warned = true;
        try {
          opts.log(`[${opts.accountId}] station history not written: ${err instanceof Error ? err.message : String(err)}`);
        } catch {
          // nothing left to do
        }
      }
    }
  }, STATION_HISTORY_TICK_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
