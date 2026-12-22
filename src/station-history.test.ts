import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getStationHistoryPath,
  pruneStationHistory,
  readStationHistory,
  recordStationHistory,
  resolveStationHistoryDays,
  setStationHistoryPathForTests,
  startStationHistory,
  STATION_HISTORY_TICK_MS,
  stationHistoryDays,
  summarizeStationHistory,
  type StationHistoryRow,
} from "./station-history.js";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-01-10T00:30:00Z");
let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "station-history-"));
  path = join(dir, "history.jsonl");
  setStationHistoryPathForTests(path);
});

afterEach(() => {
  vi.useRealTimers();
  setStationHistoryPathForTests(undefined);
  rmSync(dir, { recursive: true, force: true });
});

const row = (hour: number, rx: number, uptimeS: number, heard = 10, rxBad = 0): StationHistoryRow => ({
  ts: new Date(T0 + hour * HOUR).toISOString(),
  gauges: { heard24h: heard },
  counters: { rx, rxBad },
  uptimeS,
});

describe("station history file", () => {
  it("writes one private line per hour, numbers only", () => {
    const collect = () => ({
      gauges: { heard24h: 12, noiseFloorDbm: undefined, bad: Number.NaN },
      counters: { rx: 5 },
      uptimeS: 60,
    });
    expect(recordStationHistory("default", 30, collect, T0)).toBe(true);
    expect(recordStationHistory("default", 30, collect, T0 + 10 * 60_000)).toBe(false);
    expect(recordStationHistory("default", 30, collect, T0 + HOUR)).toBe(true);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toEqual({
      ts: "2026-01-10T00:30:00.000Z",
      gauges: { heard24h: 12 },
      counters: { rx: 5 },
      uptimeS: 60,
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("writes nothing while the radio has not reported yet", () => {
    expect(recordStationHistory("default", 30, () => undefined, T0)).toBe(false);
    expect(existsSync(path)).toBe(false);
  });

  it("keeps to one line per hour after a line with a time in the future", () => {
    const collect = () => ({ gauges: { heard24h: 1 } });
    recordStationHistory("default", 30, collect, T0 + 100 * 24 * HOUR); // the clock was wrong
    expect(recordStationHistory("default", 30, collect, T0)).toBe(true);
    expect(recordStationHistory("default", 30, collect, T0 + 5 * 60_000)).toBe(false);
    expect(recordStationHistory("default", 30, collect, T0 + HOUR)).toBe(true);
  });

  it("drops old and broken lines, and survives a torn last line", () => {
    recordStationHistory("default", 30, () => ({ gauges: { heard24h: 1 } }), T0);
    recordStationHistory("default", 30, () => ({ gauges: { heard24h: 2 } }), T0 + 40 * 24 * HOUR);
    appendFileSync(path, '{"ts":"2026-02-19T0');
    expect(readStationHistory("default").map((r) => r.gauges.heard24h)).toEqual([2]);
    pruneStationHistory("default", 30, T0 + 40 * 24 * HOUR);
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(1);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("keeps named accounts apart and never leaves the test directory", () => {
    setStationHistoryPathForTests(undefined);
    expect(getStationHistoryPath("hilltop")).toBe(getStationHistoryPath("default").replace(/\.jsonl$/, ".hilltop.jsonl"));
    expect(getStationHistoryPath("default").startsWith(tmpdir())).toBe(true);
  });

  it("treats anything but a positive number of days as off", () => {
    expect([undefined, 0, -3, Number.NaN, "30", 0.5].map(resolveStationHistoryDays)).toEqual([0, 0, 0, 0, 0, 0]);
    expect([1, 30.7, 9999].map(resolveStationHistoryDays)).toEqual([1, 30, 365]);
  });
});

describe("daily summary", () => {
  it("counts per day, also across a reboot", () => {
    const rows = [row(0, 100, 1000), row(1, 130, 4600, 20, 3), row(2, 10, 600, 30, 1), row(3, 25, 4200, 40, 1)];
    const [day] = summarizeStationHistory(rows, 7, T0 + 4 * HOUR);
    expect(day).toEqual({
      date: "2026-01-10",
      samples: 4,
      gauges: { heard24h: { min: 10, median: 25, max: 40 } },
      // 30 before the reboot, 10 since it, then 15 more
      counters: { rx: 55, rxBad: 4 },
    });
  });

  it("notices a reboot even when the counter is already higher than before", () => {
    const [day] = summarizeStationHistory([row(0, 5, 90_000), row(1, 50, 3000)], 7, T0 + 2 * HOUR);
    expect(day!.counters.rx).toBe(50);
  });

  it("does not book a long outage on one day", () => {
    const days = summarizeStationHistory([row(0, 100, 1000), row(48, 900, 173_800), row(49, 910, 177_400)], 7, T0 + 50 * HOUR);
    expect(days.map((d) => [d.date, d.samples, d.counters.rx])).toEqual([
      ["2026-01-10", 1, undefined],
      ["2026-01-12", 2, 10],
    ]);
  });

  it("limits the days, but still uses the line before them for the first step", () => {
    const days = summarizeStationHistory([row(23, 100, 1000), row(24, 107, 4600)], 1, T0 + 24 * HOUR);
    expect(days).toHaveLength(1);
    expect(days[0]!.counters.rx).toBe(7);
  });

  it("ignores lines from the future and sorts the rest", () => {
    writeFileSync(path, [row(1, 2, 2), row(0, 1, 1), row(9999, 9, 9)].map((r) => JSON.stringify(r)).join("\n"));
    const days = stationHistoryDays("default", 30, T0 + HOUR);
    expect(days).toHaveLength(1);
    expect(days[0]!.samples).toBe(2);
  });

  it("answers with an empty list when there is no file", () => {
    expect(stationHistoryDays("default", 30, T0)).toEqual([]);
  });
});

describe("sampler", () => {
  it("does nothing when switched off", () => {
    vi.useFakeTimers();
    const collect = vi.fn();
    startStationHistory({ accountId: "default", retentionDays: 0, collect, log: () => {} });
    vi.advanceTimersByTime(3 * HOUR);
    expect(collect).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("samples once per hour until it is stopped", () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-10T00:00:00Z") });
    const stop = startStationHistory({
      accountId: "default",
      retentionDays: 30,
      collect: () => ({ gauges: { heard24h: 3 } }),
      log: () => {},
    });
    vi.advanceTimersByTime(STATION_HISTORY_TICK_MS - 1);
    expect(existsSync(path)).toBe(false);
    vi.advanceTimersByTime(3 * HOUR);
    expect(readStationHistory("default")).toHaveLength(4);
    stop();
    vi.advanceTimersByTime(3 * HOUR);
    expect(readStationHistory("default")).toHaveLength(4);
  });

  it("never throws out of the timer and logs a failure once", () => {
    vi.useFakeTimers({ now: T0 });
    setStationHistoryPathForTests(dir); // a directory: every write fails, like a full or read-only disk
    const log = vi.fn();
    const stop = startStationHistory({ accountId: "default", retentionDays: 30, collect: () => ({ gauges: {} }), log });
    expect(() => vi.advanceTimersByTime(5 * HOUR)).not.toThrow();
    expect(log).toHaveBeenCalledTimes(1);
    stop();
  });
});
