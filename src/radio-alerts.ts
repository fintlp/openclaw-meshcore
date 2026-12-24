import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RADIO_ALERTS_BASENAME, pluginStateDir } from "./state-dir.js";
import { readStationHistory, type StationHistoryRow } from "./station-history.js";

/**
 * Radio warnings, off by default: tell the owner when the noise floor rises,
 * reception drops, a watched node goes quiet or a battery runs low.
 *
 * The plugin only compares numbers it already has and appends a line to a
 * small feed file. An OpenClaw automation follows that file and forwards each
 * line to the owner's chat. Nothing here transmits on the mesh, calls a model
 * or wakes an agent.
 *
 * The text of a warning holds numbers, node ids from the owner's own config
 * and the owner's own labels. Node names and other text from the mesh never
 * get into it, because the forwarded line ends up in a chat an agent reads.
 *
 * This file is the same in openclaw-meshtastic and openclaw-meshcore. What
 * differs per network lives in radio-alerts-source.ts.
 */
export type RadioAlertsConfig = {
  enabled?: boolean;
  noiseRiseDb?: number;
  noiseLimitDbm?: number;
  receptionDropPercent?: number;
  quietHours?: number;
  watchNodes?: Array<{ id: string; label?: string; quietHours?: number }>;
  reminderDays?: number;
};

export type RadioAlertPolicy = {
  noiseRiseDb: number;
  noiseLimitDbm: number;
  receptionDropPercent: number;
  quietHours: number;
  reminderDays: number;
  battery: {
    /** Warn at or below this value; 0 is off. */
    low: number;
    /** A warning for this limit ends at or above the value returned here. */
    okFor: (low: number) => number;
    /** Low readings in a row before a warning. */
    confirm: number;
    unit: "%" | "mV";
    format: (value: number) => string;
  };
};

export type BatteryReading = {
  value: number;
  /** Time of the reading; a repeated one counts once. */
  at: number;
  /** Low readings in a row before a warning, when not the usual number. */
  confirm?: number;
};

export type RadioReadings = {
  ownBattery?: BatteryReading;
  nodes: Array<{
    /** Id from the owner's config, in its canonical short form. */
    id: string;
    label?: string;
    /** Changes whenever the node is heard again. Missing while the node is not in the node list. */
    heardMark?: number;
    battery?: BatteryReading;
    /** The owner's limits for this node; without them the account's limits count. 0 is off. */
    quietHours?: number;
    batteryLow?: number;
  }>;
};

/** What a panel shows: one short line, and the number behind it with its limit. */
type Brief = { text: string; value: number; limit: number; unit: string };

type ActiveAlert = { since: number; notifiedAt: number; value?: number; baseline?: number; brief: Brief; worst: Brief };

/** Noise and silence are worse when higher, reception and battery when lower. */
const worseOf = (a: Brief, b: Brief): Brief => ((a.unit === "dBm" || a.unit === "h" ? b.value > a.value : b.value < a.value) ? b : a);

type PastAlert = Brief & { key: string; since: number; until: number };

export type RadioCheckState = "off" | "waiting" | "low-traffic" | "ok" | "warning";

export type RadioAlertState = {
  version: 1;
  lastTick?: number;
  active: Record<string, ActiveAlert>;
  /** When a warning last ended, so a value at the edge cannot send one after the other. */
  ended: Record<string, number>;
  lowBattery: Record<string, { at: number; count: number }>;
  nodes: Record<string, { mark?: number; silentMs: number }>;
  /** Warnings that are over, newest first. */
  past: PastAlert[];
  checks: { noise: RadioCheckState; reception: RadioCheckState };
};

export type RadioAlertEvent = {
  ts: string;
  kind: "noise" | "reception" | "battery" | "quiet";
  state: "raised" | "worse" | "reminder" | "ended";
  text: string;
  nodeId?: string;
};

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
export const RADIO_ALERTS_TICK_MS = 10 * 60_000;
/** The normal level comes from this many days before the window that is judged. */
const BASELINE_DAYS = 14;
const MIN_BASELINE_SAMPLES = 48;
/** A window counts only when the radio was connected for most of it. */
const MIN_COVERAGE = 0.75;
/** Traffic differs a lot from day to day, so reception is judged over three days. */
const RECEPTION_WINDOW_H = 72;
const MIN_BASELINE_WINDOWS = 7;
/** With fewer packets than this expected in the window, a drop may be chance. */
const MIN_EXPECTED_PACKETS = 24;
const MAX_COUNTER_GAP_MS = 6 * HOUR_MS;
/** A change that stays this long is the new normal, for example after the antenna was moved. */
const NEW_NORMAL_MS = 30 * DAY_MS;
const RE_RAISE_PAUSE_MS = DAY_MS;
const MAX_PAST = 100;
const MAX_PAST_SHOWN = 20;
/** Below this a history needs days until it can tell a rise from the normal level. */
export const RADIO_ALERTS_MIN_HISTORY_DAYS = 14;
export const RADIO_ALERTS_FEED_MAX_BYTES = 64 * 1024;

export function emptyRadioAlertState(): RadioAlertState {
  return { version: 1, active: {}, ended: {}, lowBattery: {}, nodes: {}, past: [], checks: { noise: "waiting", reception: "waiting" } };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const fmt = (value: number) => String(Math.round(value * 10) / 10);

/** Noise readings in (from, to]. A radio that has just started reports 0. */
function noiseBetween(rows: StationHistoryRow[], from: number, to: number): number[] {
  const out: number[] = [];
  for (const row of rows) {
    const t = Date.parse(row.ts);
    const noise = row.gauges.noiseFloorDbm;
    if (t > from && t <= to && noise !== undefined && noise < -30 && noise > -150) {
      out.push(noise);
    }
  }
  return out;
}

type ReceptionStep = { from: number; to: number; good: number };

/** Undamaged packets received between two lines of the history. A restart of the radio starts its counters at 0. */
function receptionSteps(rows: StationHistoryRow[]): ReceptionStep[] {
  const steps: ReceptionStep[] = [];
  let prev: { t: number; rx: number; bad: number; uptimeS?: number } | undefined;
  for (const row of rows) {
    const rx = row.counters?.rx;
    if (rx === undefined) {
      continue;
    }
    const cur = { t: Date.parse(row.ts), rx, bad: row.counters?.rxBad ?? 0, uptimeS: row.uptimeS };
    if (prev && cur.t > prev.t && cur.t - prev.t <= MAX_COUNTER_GAP_MS) {
      const restarted =
        cur.rx < prev.rx ||
        cur.bad < prev.bad ||
        (cur.uptimeS !== undefined && prev.uptimeS !== undefined && cur.uptimeS < prev.uptimeS);
      const base = restarted ? { rx: 0, bad: 0 } : prev;
      steps.push({ from: prev.t, to: cur.t, good: Math.max(0, cur.rx - base.rx - (cur.bad - base.bad)) });
    }
    prev = cur;
  }
  return steps;
}

/** Undamaged packets per hour in the window that ends at `end`; undefined when too little of it was recorded. */
function receptionRate(steps: ReceptionStep[], end: number): number | undefined {
  let good = 0;
  let covered = 0;
  for (const step of steps) {
    if (step.to <= end && step.to > end - RECEPTION_WINDOW_H * HOUR_MS) {
      good += step.good;
      covered += step.to - step.from;
    }
  }
  return covered >= RECEPTION_WINDOW_H * HOUR_MS * MIN_COVERAGE ? good / (covered / HOUR_MS) : undefined;
}

type Check = {
  kind: RadioAlertEvent["kind"];
  bad: boolean;
  good: boolean;
  text: string;
  endedText: string;
  brief: Brief;
  /** Too little traffic to tell a fault from chance. */
  lowTraffic?: boolean;
  worse?: boolean;
  nodeId?: string;
  keep?: Pick<ActiveAlert, "value" | "baseline">;
};

function checkNoise(rows: StationHistoryRow[], policy: RadioAlertPolicy, active: ActiveAlert | undefined, now: number): Check | undefined {
  const recent = noiseBetween(rows, now - DAY_MS, now);
  if (recent.length < 24 * MIN_COVERAGE) {
    return undefined;
  }
  // The lower middle value: right after a jump, the average of the two middle ones is a level that never was.
  const level = [...recent].sort((a, b) => a - b)[Math.floor((recent.length - 1) / 2)]!;
  const before = noiseBetween(rows, now - (BASELINE_DAYS + 1) * DAY_MS, now - DAY_MS);
  const newNormal = active !== undefined && now - active.since > NEW_NORMAL_MS;
  // While a warning is open, compare with the level from before it, or the fault would become the normal level.
  const usual = newNormal ? undefined : (active?.baseline ?? (before.length >= MIN_BASELINE_SAMPLES ? median(before) : undefined));
  const { noiseRiseDb: rise, noiseLimitDbm: limit } = policy;
  const rose = rise > 0 && usual !== undefined && level - usual >= rise;
  const high = limit < 0 && level >= limit;
  const limits = [...(limit < 0 ? [limit] : []), ...(rise > 0 && usual !== undefined ? [usual + rise] : [])];
  const compared = usual === undefined ? "" : `, usual level ${fmt(usual)} dBm`;
  return {
    kind: "noise",
    bad: rose || high,
    good:
      (rise <= 0 || usual === undefined || level - usual <= rise / 2) && (limit >= 0 || level <= limit - 3),
    worse: active?.value !== undefined && level - active.value >= Math.max(rise, 6),
    text:
      `noise floor is ${fmt(level)} dBm (middle value of the last 24 hours${compared}` +
      `${high ? `, warning limit ${fmt(limit)} dBm` : ""}). Weak stations may no longer be heard.`,
    endedText: newNormal
      ? `noise floor has been at about ${fmt(level)} dBm for 30 days. This now counts as the usual level.`
      : `noise floor is back to ${fmt(level)} dBm (middle value of the last 24 hours).`,
    brief: {
      text: `Noise floor ${fmt(level)} dBm${usual === undefined ? "" : `, usual ${fmt(usual)} dBm`}`,
      value: level,
      limit: Math.min(...limits, 0),
      unit: "dBm",
    },
    keep: { value: level, baseline: usual },
  };
}

function checkReception(rows: StationHistoryRow[], policy: RadioAlertPolicy, active: ActiveAlert | undefined, now: number): Check | undefined {
  const drop = policy.receptionDropPercent / 100;
  if (drop <= 0) {
    return undefined;
  }
  const steps = receptionSteps(rows.filter((row) => Date.parse(row.ts) > now - (BASELINE_DAYS + 4) * DAY_MS));
  const rate = receptionRate(steps, now);
  const before: number[] = [];
  for (let end = now - RECEPTION_WINDOW_H * HOUR_MS; end >= now - BASELINE_DAYS * DAY_MS; end -= DAY_MS) {
    const past = receptionRate(steps, end);
    if (past !== undefined) before.push(past);
  }
  const usual = active?.baseline ?? (before.length >= MIN_BASELINE_WINDOWS ? median(before) : undefined);
  if (rate === undefined || usual === undefined) {
    return undefined;
  }
  const newNormal = active !== undefined && now - active.since > NEW_NORMAL_MS;
  const enough = usual * RECEPTION_WINDOW_H >= MIN_EXPECTED_PACKETS;
  const perDay = `${fmt(rate * 24)} undamaged packets per day (last ${RECEPTION_WINDOW_H} hours, usual ${fmt(usual * 24)})`;
  return {
    kind: "reception",
    // Traffic comes in bursts, so the window must also be poorer than every window of the two weeks before.
    bad: enough && rate <= usual * (1 - drop) && rate < Math.min(...before),
    good: newNormal || rate >= usual * (1 - drop / 2),
    text: `the radio receives much less than usual: ${perDay}.`,
    endedText: newNormal
      ? `reception has been at about ${fmt(rate * 24)} undamaged packets per day for 30 days. This now counts as usual.`
      : `reception is back: ${perDay}.`,
    brief: {
      text: `Reception ${Math.round(rate * 24)} good packets a day, usual ${Math.round(usual * 24)}`,
      value: Math.round(rate * 24),
      limit: Math.round(usual * (1 - drop) * 24),
      unit: "packets/day",
    },
    lowTraffic: !enough,
    keep: { baseline: usual },
  };
}

/** Compare the current numbers with the state of the last look. Pure: no files, no clock. */
export function evaluateRadioAlerts(input: {
  state: RadioAlertState;
  rows: StationHistoryRow[];
  readings: RadioReadings;
  policy: RadioAlertPolicy;
  now: number;
}): { state: RadioAlertState; events: RadioAlertEvent[] } {
  const { rows, readings, policy, now } = input;
  const state = structuredClone(input.state);
  const events: RadioAlertEvent[] = [];

  const apply = (key: string, check: Check | undefined) => {
    if (!check) {
      return; // no data: neither better nor worse
    }
    const emit = (what: RadioAlertEvent["state"], text: string) => {
      events.push({
        ts: new Date(now).toISOString(),
        kind: check.kind,
        state: what,
        text,
        ...(check.nodeId ? { nodeId: check.nodeId } : {}),
      });
    };
    const active = state.active[key];
    // The 24-hour window still holds hours from before the change on the first day: follow the level quietly.
    if (active?.value !== undefined && check.keep?.value !== undefined && now - active.since < DAY_MS) {
      active.value = Math.max(active.value, check.keep.value);
      check.worse = false;
    }
    if (!active) {
      if (check.bad && !(now - (state.ended[key] ?? -Infinity) < RE_RAISE_PAUSE_MS)) {
        state.active[key] = { since: now, notifiedAt: now, ...check.keep, brief: check.brief, worst: check.brief };
        emit("raised", `Warning: ${check.text}`);
      }
      return;
    }
    if (check.good) {
      delete state.active[key];
      state.past = [{ key, since: active.since, until: now, ...active.worst }, ...state.past].slice(0, MAX_PAST);
      state.ended[key] = now;
      emit("ended", `All clear: ${check.endedText}`);
      return;
    }
    active.brief = check.brief;
    active.worst = worseOf(active.worst, check.brief);
    if (check.worse) {
      active.notifiedAt = now;
      active.value = check.keep?.value;
      emit("worse", `Getting worse: ${check.text}`);
    } else if (policy.reminderDays > 0 && now - active.notifiedAt >= policy.reminderDays * DAY_MS) {
      active.notifiedAt = now;
      const days = Math.round((now - active.since) / DAY_MS);
      emit("reminder", `Still open after ${days} ${days === 1 ? "day" : "days"}: ${check.text}`);
    }
  };

  /** The owner switched this check off: an open warning goes without an all-clear. */
  const dismiss = (key: string) => {
    delete state.active[key];
  };

  const trend = (kind: "noise" | "reception", on: boolean, look: typeof checkNoise) => {
    if (!on) {
      dismiss(kind);
      state.checks[kind] = "off";
      return;
    }
    const check = look(rows, policy, state.active[kind], now);
    apply(kind, check);
    state.checks[kind] = state.active[kind] ? "warning" : !check ? "waiting" : check.lowTraffic ? "low-traffic" : "ok";
  };
  trend("noise", policy.noiseRiseDb > 0 || policy.noiseLimitDbm < 0, checkNoise);
  trend("reception", policy.receptionDropPercent > 0, checkReception);

  const battery = (key: string, who: string, reading: BatteryReading | undefined, low: number, nodeId?: string) => {
    const { okFor, confirm, format, unit } = policy.battery;
    if (low <= 0) {
      dismiss(`battery:${key}`);
      delete state.lowBattery[key];
      return;
    }
    if (!reading) {
      return;
    }
    const seen = state.lowBattery[key];
    if (reading.value > low) {
      delete state.lowBattery[key];
    } else if (seen?.at !== reading.at) {
      state.lowBattery[key] = { at: reading.at, count: (seen?.count ?? 0) + 1 };
    }
    apply(`battery:${key}`, {
      kind: "battery",
      bad: (state.lowBattery[key]?.count ?? 0) >= (reading.confirm ?? confirm),
      good: reading.value >= okFor(low),
      text: `battery of ${who} is low: ${format(reading.value)} (warning limit ${format(low)}).`,
      endedText: `battery of ${who} is fine again.`,
      brief: { text: `Battery of ${who} at ${format(reading.value)}, limit ${format(low)}`, value: reading.value, limit: low, unit },
      nodeId,
    });
  };

  battery("own", "the gateway's radio", readings.ownBattery, policy.battery.low);

  // Silence counts only while this gateway listens, so an outage here does not make every node look dead.
  const listened = state.lastTick === undefined ? 0 : Math.min(2 * RADIO_ALERTS_TICK_MS, Math.max(0, now - state.lastTick));
  state.lastTick = now;
  const watched = new Set(readings.nodes.map((node) => node.id));
  for (const node of readings.nodes) {
    const who = node.label ? `${node.label} (${node.id})` : node.id;
    const seen = state.nodes[node.id] ?? { silentMs: 0 };
    const heard = node.heardMark !== undefined && node.heardMark !== seen.mark;
    state.nodes[node.id] = heard
      ? { mark: node.heardMark, silentMs: 0 }
      : { ...seen, silentMs: seen.silentMs + listened };
    const { silentMs } = state.nodes[node.id]!;
    const quietHours = node.quietHours ?? policy.quietHours;
    if (quietHours <= 0) dismiss(`quiet:${node.id}`);
    else apply(`quiet:${node.id}`, {
      kind: "quiet",
      bad: silentMs >= quietHours * HOUR_MS,
      good: silentMs < quietHours * HOUR_MS,
      text: `node ${who} has not been heard for ${Math.floor(silentMs / HOUR_MS)} hours.`,
      endedText: `node ${who} is heard again.`,
      brief: {
        text: `${who} not heard for ${Math.floor(silentMs / HOUR_MS)} hours`,
        value: Math.floor(silentMs / HOUR_MS),
        limit: quietHours,
        unit: "h",
      },
      nodeId: node.id,
    });
    battery(node.id, `node ${who}`, node.battery, node.batteryLow ?? policy.battery.low, node.id);
  }

  // Forget nodes that are no longer on the owner's list, and old pauses.
  for (const id of Object.keys(state.nodes)) if (!watched.has(id)) delete state.nodes[id];
  for (const id of Object.keys(state.lowBattery)) if (id !== "own" && !watched.has(id)) delete state.lowBattery[id];
  for (const key of Object.keys(state.active)) {
    const id = /^(?:quiet|battery):(.+)$/.exec(key)?.[1];
    if (id && id !== "own" && !watched.has(id)) delete state.active[key];
  }
  for (const [key, at] of Object.entries(state.ended)) if (now - at >= RE_RAISE_PAUSE_MS) delete state.ended[key];
  return { state, events };
}

export type RadioWarning = Brief & {
  id: string;
  kind: RadioAlertEvent["kind"];
  /** Only for a watched node. The name is the owner's own label. */
  node?: { id: string; name?: string };
  since: string;
  /** Only on a warning that is over. */
  until?: string;
};

export type RadioWarnings = {
  enabled: boolean;
  /** Time of the last check. Nothing is checked while the link to the radio is down. */
  checkedAt?: string;
  checks: RadioAlertState["checks"];
  nodes: Array<{
    id: string;
    name?: string;
    /** Hours of listening since the node was last heard. */
    silentHours?: number;
    quietHours: number;
    battery?: number;
    batteryLow?: number;
    unit?: string;
  }>;
  open: RadioWarning[];
  past: RadioWarning[];
};

/** What the dashboard feed shows. Pure and read-only. */
export function radioWarningsView(
  state: RadioAlertState | undefined,
  readings: RadioReadings,
  policy: RadioAlertPolicy,
): RadioWarnings {
  if (!state) {
    return { enabled: false, checks: { noise: "off", reception: "off" }, nodes: [], open: [], past: [] };
  }
  const names = new Map(readings.nodes.map((node) => [node.id, node.label]));
  const entry = (key: string, since: number, { text, value, limit, unit }: Brief, until?: number): RadioWarning => {
    const [kind, id] = key.split(":") as [RadioAlertEvent["kind"], string | undefined];
    const name = id && names.get(id);
    return {
      id: `${key}@${new Date(since).toISOString()}`,
      kind,
      ...(id && id !== "own" ? { node: { id, ...(name ? { name } : {}) } } : {}),
      since: new Date(since).toISOString(),
      ...(until === undefined ? {} : { until: new Date(until).toISOString() }),
      value,
      limit,
      unit,
      text,
    };
  };
  return {
    enabled: true,
    ...(state.lastTick === undefined ? {} : { checkedAt: new Date(state.lastTick).toISOString() }),
    checks: { ...state.checks },
    nodes: readings.nodes.map((node) => {
      const seen = state.nodes[node.id];
      const low = node.batteryLow ?? policy.battery.low;
      return {
        id: node.id,
        ...(node.label ? { name: node.label } : {}),
        ...(seen ? { silentHours: Math.floor(seen.silentMs / HOUR_MS) } : {}),
        quietHours: node.quietHours ?? policy.quietHours,
        ...(node.battery ? { battery: node.battery.value, batteryLow: low, unit: policy.battery.unit } : {}),
      };
    }),
    open: Object.entries(state.active)
      .sort(([, a], [, b]) => b.since - a.since)
      .map(([key, alert]) => entry(key, alert.since, alert.brief)),
    past: state.past.slice(0, MAX_PAST_SHOWN).map((alert) => entry(alert.key, alert.since, alert, alert.until)),
  };
}

/** The owner's own label, made safe for one line of chat text. */
export function cleanRadioAlertLabel(label: string | undefined): string | undefined {
  const text = (label ?? "").replace(/[^\p{L}\p{M}\p{N} ._-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 32);
  return text || undefined;
}

let testDir: string | undefined;

/** @internal Test-only directory override; avoids env-var races across parallel test files. */
export function setRadioAlertsDirForTests(dir: string | undefined): void {
  testDir = dir;
}

function filePath(accountId: string | undefined, extension: string): string {
  const base = join(testDir ?? pluginStateDir(), RADIO_ALERTS_BASENAME);
  return accountId && accountId !== "default" ? `${base}.${accountId}${extension}` : `${base}${extension}`;
}

/** The hand-off file an automation follows. */
export function getRadioAlertFeedPath(accountId?: string): string {
  return filePath(accountId, ".jsonl");
}

export function getRadioAlertStatePath(accountId?: string): string {
  return filePath(accountId, "-state.json");
}

export function readRadioAlertState(accountId?: string): RadioAlertState {
  try {
    const raw = JSON.parse(readFileSync(getRadioAlertStatePath(accountId), "utf8")) as Partial<RadioAlertState> | null;
    const maps = [raw?.active, raw?.ended, raw?.lowBattery, raw?.nodes];
    const isMap = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value);
    if (raw?.version === 1 && [...maps, raw.checks].every(isMap) && Array.isArray(raw.past)) {
      const state = raw as RadioAlertState;
      // A damaged entry must not stop every later check.
      for (const [key, alert] of Object.entries(state.active)) if (!alert?.brief || !alert.worst) delete state.active[key];
      return state;
    }
  } catch {
    // none yet, or damaged: start again
  }
  return emptyRadioAlertState();
}

function writeState(accountId: string | undefined, state: RadioAlertState): void {
  const path = getRadioAlertStatePath(accountId);
  const tmpPath = `${path}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(tmpPath, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameSync(tmpPath, path);
}

/** Append only: a follower (tail -F) would replay a file that is rewritten. Too large: start a new one. */
function appendEvents(accountId: string | undefined, events: RadioAlertEvent[]): void {
  const path = getRadioAlertFeedPath(accountId);
  mkdirSync(dirname(path), { recursive: true });
  if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) >= RADIO_ALERTS_FEED_MAX_BYTES) {
    rmSync(path, { force: true });
  }
  const account = accountId && accountId !== "default" ? { accountId } : {};
  appendFileSync(path, events.map((event) => `${JSON.stringify({ ...event, ...account })}\n`).join(""), { mode: 0o600 });
}

/**
 * Look every 10 minutes while the radio link is up. Returns the stop function.
 * Every error stays in here: a throw in a timer is an uncaught exception, and
 * OpenClaw exits the whole gateway on that.
 */
export function startRadioAlerts(opts: {
  accountId: string;
  enabled: boolean;
  historyDays: number;
  policy: RadioAlertPolicy;
  collect: (nowMs: number) => RadioReadings;
  log: (line: string) => void;
}): () => void {
  if (!opts.enabled) {
    return () => {};
  }
  const log = (line: string) => {
    try {
      opts.log(`[${opts.accountId}] ${line}`);
    } catch {
      // nothing left to do
    }
  };
  if (opts.historyDays < RADIO_ALERTS_MIN_HISTORY_DAYS) {
    log(
      `radio warnings: noise and reception need stationHistoryDays of at least ${RADIO_ALERTS_MIN_HISTORY_DAYS} ` +
        `(now ${opts.historyDays}); battery and quiet nodes work without it`,
    );
  }
  // Without a history there is nothing to compare.
  const policy = opts.historyDays > 0 ? opts.policy : { ...opts.policy, noiseRiseDb: 0, noiseLimitDbm: 0, receptionDropPercent: 0 };
  let state: RadioAlertState | undefined;
  let warned = false;
  const timer = setInterval(() => {
    try {
      const now = Date.now();
      const next = evaluateRadioAlerts({
        state: (state ??= readRadioAlertState(opts.accountId)),
        rows: opts.historyDays > 0 ? readStationHistory(opts.accountId) : [],
        readings: opts.collect(now),
        policy,
        now,
      });
      if (next.events.length > 0) {
        appendEvents(opts.accountId, next.events);
      }
      // Only now: a warning that could not be written is tried again next time.
      state = next.state;
      for (const event of next.events) {
        log(`radio warning written: ${event.kind} ${event.state}`);
      }
      writeState(opts.accountId, state);
      warned = false;
    } catch (err) {
      if (!warned) {
        warned = true;
        log(`radio warnings not updated: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }, RADIO_ALERTS_TICK_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
