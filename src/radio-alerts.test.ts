import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanRadioAlertLabel,
  emptyRadioAlertState,
  evaluateRadioAlerts,
  getRadioAlertFeedPath,
  getRadioAlertStatePath,
  RADIO_ALERTS_FEED_MAX_BYTES,
  RADIO_ALERTS_TICK_MS,
  readRadioAlertState,
  setRadioAlertsDirForTests,
  startRadioAlerts,
  type RadioAlertEvent,
  type RadioAlertPolicy,
  type RadioReadings,
} from "./radio-alerts.js";
import type { StationHistoryRow } from "./station-history.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-01-01T00:00:00Z");
const policy: RadioAlertPolicy = {
  noiseRiseDb: 6,
  noiseLimitDbm: -95,
  receptionDropPercent: 50,
  quietHours: 24,
  reminderDays: 7,
  battery: { low: 20, ok: 30, confirm: 1, format: (v) => `${v} %` },
};
const NONE: RadioReadings = { nodes: [] };

/** One line per hour, like the station history writes them. `at` gets the day as a fraction. */
function history(days: number, at: (day: number, hour: number) => { noise?: number; good?: number; bad?: number } | undefined) {
  const rows: StationHistoryRow[] = [];
  let rx = 0;
  let rxBad = 0;
  for (let hour = 0; hour <= days * 24; hour += 1) {
    const now = at(hour / 24, hour);
    if (!now) continue;
    rx += (now.good ?? 0) + (now.bad ?? 0);
    rxBad += now.bad ?? 0;
    rows.push({
      ts: new Date(T0 + hour * HOUR).toISOString(),
      gauges: now.noise === undefined ? {} : { noiseFloorDbm: now.noise },
      ...(now.good === undefined ? {} : { counters: { rx, rxBad } }),
      uptimeS: hour * 3600,
    });
  }
  return rows;
}

/** Look once per hour over the whole history. Returns each event with the day it came. */
function replay(rows: StationHistoryRow[], days: number, over: Partial<RadioAlertPolicy> = {}) {
  let state = emptyRadioAlertState();
  const out: Array<RadioAlertEvent & { day: number }> = [];
  for (let hour = 0; hour <= days * 24; hour += 1) {
    const now = T0 + hour * HOUR;
    const known = rows.filter((row) => Date.parse(row.ts) <= now);
    const next = evaluateRadioAlerts({ state, rows: known, readings: NONE, policy: { ...policy, ...over }, now });
    state = next.state;
    out.push(...next.events.map((event) => ({ ...event, day: hour / 24 })));
  }
  return out;
}

const short = (events: RadioAlertEvent[]) => events.map((e) => `${e.kind} ${e.state}`);

describe("noise", () => {
  it("warns within a day when the noise floor jumps from -110 to -88 dBm, and keeps reminding", () => {
    const events = replay(history(24, (day) => ({ noise: day <= 8 ? -110 : -88 })), 24);
    expect(short(events)).toEqual(["noise raised", "noise reminder", "noise reminder"]);
    expect(events[0]!.day - 8).toBeLessThanOrEqual(1);
    expect(events[0]!.text).toContain("-88 dBm");
    expect(events[0]!.text).toContain("usual level -110 dBm");
    expect(events[1]!.text).toContain("Still open after 7 days");
  });

  it("warns on the first full day when the noise was already high at the start", () => {
    const events = replay(history(3, () => ({ noise: -88 })), 3);
    expect(short(events)).toEqual(["noise raised"]);
    expect(events[0]!.day).toBeLessThan(1);
    expect(events[0]!.text).toContain("warning limit -95 dBm");
  });

  it("finds a rise that stays below the fixed limit, and a slow one", () => {
    expect(short(replay(history(12, (day) => ({ noise: day <= 8 ? -115 : -105 })), 12))).toEqual(["noise raised"]);
    expect(short(replay(history(30, (day) => ({ noise: -118 + day * 0.9 })), 30, { noiseLimitDbm: 0 }))[0]).toBe("noise raised");
  });

  it("stays silent on a day and night pattern and on short bursts", () => {
    const events = replay(history(20, (_day, hour) => ({ noise: hour % 24 < 12 ? -112 : hour % 24 === 15 ? -80 : -104 })), 20);
    expect(events).toEqual([]);
  });

  it("gives the all clear once, and does not start again at once", () => {
    const events = replay(history(14, (day) => ({ noise: day > 8 && day <= 10 ? -90 : -110 })), 14);
    expect(short(events)).toEqual(["noise raised", "noise ended"]);
  });

  it("says when it gets worse", () => {
    const events = replay(history(12, (day) => ({ noise: day <= 6 ? -110 : day <= 9 ? -100 : -85 })), 12);
    expect(short(events)).toEqual(["noise raised", "noise worse"]);
  });

  it("takes a lasting change below the limit as the new normal after 30 days", () => {
    const events = replay(history(60, (day) => ({ noise: day <= 8 ? -115 : -104 })), 60, { reminderDays: 0 });
    expect(short(events)).toEqual(["noise raised", "noise ended"]);
    expect(events[1]!.text).toContain("now counts as the usual level");
  });

  it("does not judge from the 0 of a freshly started radio or from a few lines", () => {
    expect(replay(history(5, () => ({ noise: 0 })), 5)).toEqual([]);
    expect(replay(history(5, (_d, hour) => (hour % 2 ? { noise: -80 } : undefined)), 5)).toEqual([]);
  });
});

describe("reception", () => {
  it("warns within three days when most packets stop, also across a restart of the radio", () => {
    const rows = history(14, (day) => ({ good: day <= 9 ? 20 : 2, bad: day <= 9 ? 1 : 15 }));
    const restarted = rows.map((row) => {
      const hour = (Date.parse(row.ts) - T0) / HOUR;
      if (hour < 100) return row;
      const at100 = rows[100]!.counters!;
      return {
        ...row,
        counters: { rx: row.counters!.rx! - at100.rx!, rxBad: row.counters!.rxBad! - at100.rxBad! },
        uptimeS: (hour - 100) * 3600,
      };
    });
    for (const variant of [rows, restarted]) {
      const events = replay(variant, 14);
      expect(short(events)).toEqual(["reception raised"]);
      expect(events[0]!.day - 9).toBeLessThanOrEqual(3);
      expect(events[0]!.text).toContain("usual 480");
    }
  });

  it("stays silent on a single poor day", () => {
    expect(replay(history(20, (day) => ({ good: day > 14 && day <= 15 ? 1 : 20 })), 20)).toEqual([]);
  });

  it("also works on a mesh with little traffic", () => {
    const events = replay(history(20, (day, hour) => ({ good: day <= 12 && hour % 2 === 0 ? 1 : 0 })), 20);
    expect(short(events)[0]).toBe("reception raised");
    expect(events[0]!.day - 12).toBeLessThanOrEqual(3);
  });

  it("stays silent on almost no traffic, on bursts and while the gateway is off", () => {
    expect(replay(history(20, (day, hour) => ({ good: day <= 12 && hour % 6 === 0 ? 1 : 0 })), 20)).toEqual([]);
    expect(replay(history(28, (day) => ({ good: Math.floor(day) % 4 === 0 ? 60 : 8 })), 28)).toEqual([]);
    expect(replay(history(20, (day) => (day > 10 && day < 13 ? undefined : { good: 20 })), 20)).toEqual([]);
  });

  it("gives the all clear when packets come back", () => {
    const events = replay(history(16, (day) => ({ good: day > 9 && day <= 12 ? 1 : 20 })), 16);
    expect(short(events)).toEqual(["reception raised", "reception ended"]);
  });

  it("can be switched off", () => {
    expect(replay(history(14, (day) => ({ good: day <= 9 ? 20 : 0 })), 14, { receptionDropPercent: 0 })).toEqual([]);
  });
});

/** One look every 10 minutes with changing readings. */
function watch(hours: number, readings: (hour: number) => RadioReadings | undefined, over: Partial<RadioAlertPolicy> = {}) {
  let state = emptyRadioAlertState();
  const out: Array<RadioAlertEvent & { hour: number }> = [];
  for (let now = 0; now <= hours * HOUR; now += RADIO_ALERTS_TICK_MS) {
    const at = readings(now / HOUR);
    if (!at) continue; // the gateway is off
    const next = evaluateRadioAlerts({ state, rows: [], readings: at, policy: { ...policy, ...over }, now: T0 + now });
    state = next.state;
    out.push(...next.events.map((event) => ({ ...event, hour: now / HOUR })));
  }
  return { events: out, state };
}

describe("watched nodes", () => {
  const node = (heardMark?: number, label?: string): RadioReadings => ({ nodes: [{ id: "aabbccdd", heardMark, label }] });

  it("warns once when a node goes quiet, and once when it is back", () => {
    const { events } = watch(60, (h) => node(h < 5 ? Math.floor(h) + 1 : h < 50 ? 5 : 6, "Hilltop"));
    expect(events.map((e) => [e.kind, e.state, Math.round(e.hour)])).toEqual([
      ["quiet", "raised", 28],
      ["quiet", "ended", 50],
    ]);
    expect(events[0]!.text).toBe("Warning: node Hilltop (aabbccdd) has not been heard for 24 hours.");
    expect(events[0]!.nodeId).toBe("aabbccdd");
  });

  it("does not count the time in which the gateway itself was off", () => {
    expect(watch(72, (h) => (h > 10 && h < 60 ? undefined : node(1))).events).toEqual([]);
    expect(short(watch(90, (h) => (h > 10 && h < 60 ? undefined : node(1))).events)).toEqual(["quiet raised"]);
  });

  it("warns about a node that was never heard, and does not take a lost list entry for a sign of life", () => {
    expect(short(watch(30, () => node()).events)).toEqual(["quiet raised"]);
    expect(short(watch(40, (h) => node(h > 26 && h < 30 ? undefined : 7)).events)).toEqual(["quiet raised"]);
  });

  it("forgets a node that is taken off the list", () => {
    const { events, state } = watch(40, (h) => (h < 30 ? node(1) : NONE));
    expect(short(events)).toEqual(["quiet raised"]);
    expect([state.active, state.nodes]).toEqual([{}, {}]);
  });
});

describe("battery", () => {
  it("warns for the own radio and for a watched node, and ends only well above the limit", () => {
    const { events } = watch(10, (h) => ({
      ownBattery: { value: 60 - h * 5, at: h },
      nodes: [{ id: "aabbccdd", heardMark: h + 1, battery: { value: [19, 21, 19, 25, 101][Math.min(4, Math.floor(h))]!, at: h } }],
    }));
    expect(events.map((e) => `${e.nodeId ?? "own"} ${e.kind} ${e.state}`)).toEqual([
      "aabbccdd battery raised",
      "aabbccdd battery ended",
      "own battery raised",
    ]);
  });

  it("wants several different low readings when asked to, and says nothing without readings", () => {
    const battery = { ...policy.battery, confirm: 3 };
    expect(watch(5, () => ({ ownBattery: { value: 5, at: 1 }, nodes: [] }), { battery }).events).toEqual([]);
    expect(watch(5, (h) => ({ ownBattery: { value: Math.floor(h * 6) % 2 ? 5 : 80, at: h }, nodes: [] }), { battery }).events).toEqual([]);
    expect(short(watch(5, (h) => ({ ownBattery: { value: 5, at: h }, nodes: [] }), { battery }).events)).toEqual(["battery raised"]);
    expect(watch(5, () => NONE).events).toEqual([]);
  });
});

describe("label", () => {
  it("keeps one short line of plain text", () => {
    expect(cleanRadioAlertLabel("Garage Süd-1")).toBe("Garage Süd-1");
    expect(cleanRadioAlertLabel("a\nb\u202e](http://x) `rm`")).toBe("a b http x rm");
    expect(cleanRadioAlertLabel(" \u200b ")).toBeUndefined();
  });
});

describe("timer and files", () => {
  let dir: string;
  const quiet: RadioReadings = { nodes: [{ id: "aabbccdd", heardMark: 1 }] };
  const start = (over: Partial<Parameters<typeof startRadioAlerts>[0]> = {}) => {
    const log = vi.fn();
    const stop = startRadioAlerts({
      accountId: "default",
      enabled: true,
      historyDays: 0,
      policy: { ...policy, quietHours: 1 },
      collect: () => quiet,
      log,
      ...over,
    });
    return { log, stop };
  };
  const feed = () => readFileSync(getRadioAlertFeedPath(), "utf8").trim().split("\n").map((line) => JSON.parse(line) as RadioAlertEvent);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "radio-alerts-"));
    setRadioAlertsDirForTests(dir);
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
    setRadioAlertsDirForTests(undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  it("does nothing when switched off", () => {
    const { stop } = start({ enabled: false });
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });

  it("writes private files, and does not repeat a warning after a restart", () => {
    const { stop, log } = start();
    vi.advanceTimersByTime(3 * HOUR);
    stop();
    expect(feed().map((e) => `${e.kind} ${e.state}`)).toEqual(["quiet raised"]);
    expect(statSync(getRadioAlertFeedPath()).mode & 0o777).toBe(0o600);
    expect(statSync(getRadioAlertStatePath()).mode & 0o777).toBe(0o600);
    expect(log.mock.calls.map(([line]) => line as string)[0]).toContain("stationHistoryDays");
    const again = start();
    vi.advanceTimersByTime(3 * HOUR);
    again.stop();
    expect(feed()).toHaveLength(1);
  });

  it("keeps named accounts apart", () => {
    const { stop } = start({ accountId: "hilltop" });
    vi.advanceTimersByTime(2 * HOUR);
    stop();
    expect(readdirSync(dir).every((name) => name.includes("hilltop"))).toBe(true);
    expect((JSON.parse(readFileSync(getRadioAlertFeedPath("hilltop"), "utf8")) as { accountId?: string }).accountId).toBe("hilltop");
  });

  it("tries a warning again when it could not be written, never throws and logs once", () => {
    setRadioAlertsDirForTests(join(dir, "file"));
    writeFileSync(join(dir, "file"), ""); // a file where the folder should be: every write fails
    const { stop, log } = start();
    expect(() => vi.advanceTimersByTime(3 * HOUR)).not.toThrow();
    expect(log.mock.calls.filter(([line]) => String(line).includes("not updated"))).toHaveLength(1);
    setRadioAlertsDirForTests(dir);
    vi.advanceTimersByTime(HOUR);
    stop();
    expect(feed().map((e) => e.kind)).toEqual(["quiet"]);
  });

  it("starts a new feed when it is too large, and again from nothing after a damaged state file", () => {
    writeFileSync(getRadioAlertFeedPath(), "x".repeat(RADIO_ALERTS_FEED_MAX_BYTES));
    writeFileSync(getRadioAlertStatePath(), '{"version":1,"active":[]');
    expect(readRadioAlertState()).toEqual(emptyRadioAlertState());
    const { stop } = start();
    vi.advanceTimersByTime(2 * HOUR);
    stop();
    expect(feed()).toHaveLength(1);
  });
});
