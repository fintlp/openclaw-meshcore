import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pluginStateDir } from "./state-dir.js";

const GROUP_LOG_BASENAME = "meshcore-group-log";

/**
 * JSON-lines digest of admitted group/broadcast messages.
 *
 * In "digest" groupMonitorMode, monitored group messages are appended here
 * instead of being routed to agent sessions (issue #7). Entries older than
 * groupLog.retentionHours are dropped, and the file is kept under
 * groupLog.maxBytes by dropping the oldest entries.
 */
export type GroupLogEntry = {
  /** ISO 8601 timestamp when the message was received by the gateway. */
  ts: string;
  /** Mesh channel target, e.g. "channel:0". */
  channel: string;
  /** First 6 bytes of the sender public key as 12 lowercase hex chars, if known. */
  senderPubkeyPrefix?: string;
  /** Advertised sender name, if known from the contact book. */
  name?: string;
  /** "reaction" for an emoji reaction (groupLog.reactions). Missing for a text message. */
  kind?: "reaction";
  /** Message text without hidden control characters. Missing for a reaction. */
  text?: string;
  /** Emoji as sent, checked to be emoji only. Set only for a reaction whose format carries it. */
  emoji?: string;
  /** Opaque hash of the message the reaction points at, as the sending app made it. */
  replyToHash?: string;
  /** Account that received the message. Omitted for the default account to keep JSONL compact. */
  accountId?: string;
};

/** Defaults for the digest log. Change them here; the config schema and docs follow these values. */
export const DEFAULT_GROUP_LOG_RETENTION_HOURS = 72;
export const DEFAULT_GROUP_LOG_MAX_BYTES = 5 * 1024 * 1024;
/** Minimum interval between routine prune passes. An over-cap file is pruned at once. */
export const GROUP_LOG_PRUNE_INTERVAL_MS = 10 * 60 * 1000;
/**
 * An over-cap file is cut back to this share of maxBytes, not to the cap
 * itself. Cutting to exactly the cap left a full log one message away from the
 * next cut, so every message re-read and rewrote the whole file (about 20 ms
 * of blocked event loop and 5 MB of disk writes each at the default cap).
 */
export const GROUP_LOG_PRUNE_TARGET = 0.9;

export type GroupLogLimits = {
  /** Drop entries older than this. */
  retentionHours: number;
  /** Drop the oldest entries when the file grows past this size. */
  maxBytes: number;
};

export function resolveGroupLogLimits(config?: {
  retentionHours?: number;
  maxBytes?: number;
}): GroupLogLimits {
  return {
    retentionHours: config?.retentionHours ?? DEFAULT_GROUP_LOG_RETENTION_HOURS,
    maxBytes: config?.maxBytes ?? DEFAULT_GROUP_LOG_MAX_BYTES,
  };
}

let testGroupLogPath: string | undefined;
const lastPruneAt = new Map<string, number>();

/** @internal Test-only path override; avoids env-var races across parallel test files. */
export function setGroupLogPathForTests(path: string | undefined): void {
  testGroupLogPath = path;
}

export function getGroupLogPath(accountId?: string): string {
  if (testGroupLogPath) {
    return testGroupLogPath;
  }
  const base = join(pluginStateDir(), GROUP_LOG_BASENAME);
  return accountId && accountId !== "default"
    ? `${base}.${accountId}.jsonl`
    : `${base}.jsonl`;
}

/** At most this many reactions are logged per account and rolling hour, so they cannot push messages out of the log. */
export const MAX_LOGGED_REACTIONS_PER_HOUR = 120;
const REACTION_WINDOW_MS = 3_600_000;

/** Rolling-hour cap for logged reactions. One instance per running account. Bounded memory. */
export class ReactionLogGate {
  private readonly times: number[] = [];
  private full = false;

  /** "first-drop" once when the cap is reached, then "drop" until there is room again. */
  decide(now = Date.now()): "log" | "first-drop" | "drop" {
    while (this.times.length > 0 && now - this.times[0]! >= REACTION_WINDOW_MS) {
      this.times.shift();
    }
    if (this.times.length >= MAX_LOGGED_REACTIONS_PER_HOUR) {
      const first = !this.full;
      this.full = true;
      return first ? "first-drop" : "drop";
    }
    this.full = false;
    this.times.push(now);
    return "log";
  }
}

function readLines(path: string): string[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  return text.split("\n").filter((line) => line.trim().length > 0);
}

function entryTime(line: string): number | undefined {
  try {
    const parsed = JSON.parse(line) as { ts?: unknown };
    const t = typeof parsed.ts === "string" ? Date.parse(parsed.ts) : Number.NaN;
    return Number.isFinite(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Rewrite the log without entries older than the retention window, then drop
 * the oldest entries if it is over maxBytes (down to GROUP_LOG_PRUNE_TARGET of
 * the cap, so the next cut is far away). Corrupt lines (for example a torn
 * last line after a power cut) are dropped. Atomic: temp file plus rename.
 */
export function pruneGroupLogFile(path: string, limits: GroupLogLimits, now = Date.now()): void {
  lastPruneAt.set(path, now);
  if (!existsSync(path)) {
    return;
  }
  const cutoff = now - limits.retentionHours * 3_600_000;
  const kept: string[] = [];
  for (const line of readLines(path)) {
    const t = entryTime(line);
    if (t !== undefined && t >= cutoff) {
      kept.push(line);
    }
  }
  let total = kept.reduce((sum, line) => sum + Buffer.byteLength(line, "utf8") + 1, 0);
  let drop = 0;
  const target =
    total > limits.maxBytes ? Math.floor(limits.maxBytes * GROUP_LOG_PRUNE_TARGET) : limits.maxBytes;
  while (total > target && drop < kept.length) {
    total -= Buffer.byteLength(kept[drop]!, "utf8") + 1;
    drop += 1;
  }
  const lines = kept.slice(drop);
  const tmpPath = `${path}.tmp`;
  rmSync(tmpPath, { force: true });
  writeFileSync(tmpPath, lines.length ? `${lines.join("\n")}\n` : "", { mode: 0o600 });
  renameSync(tmpPath, path);
}

export type GroupLogClearResult = { removed: number; kept: number };

/**
 * Remove entries from a group log: all of them, or those received at or before
 * `untilMs`. Owner-approved clearing (#166). Atomic like a prune pass; the
 * caller runs in the gateway process, so it cannot interleave with an append.
 * Corrupt lines are dropped as well.
 */
export function clearGroupLogFile(path: string, untilMs?: number): GroupLogClearResult {
  if (!existsSync(path)) {
    return { removed: 0, kept: 0 };
  }
  const lines = readLines(path);
  const kept =
    untilMs === undefined
      ? []
      : lines.filter((line) => {
          const t = entryTime(line);
          return t !== undefined && t > untilMs;
        });
  if (kept.length === 0) {
    rmSync(path, { force: true });
  } else {
    const tmpPath = `${path}.tmp`;
    rmSync(tmpPath, { force: true });
    writeFileSync(tmpPath, `${kept.join("\n")}\n`, { mode: 0o600 });
    renameSync(tmpPath, path);
  }
  return { removed: lines.length - kept.length, kept: kept.length };
}

function isReactionLine(line: string): boolean {
  try {
    return (JSON.parse(line) as { kind?: unknown }).kind === "reaction";
  } catch {
    return false;
  }
}

/** Summary of one log file for status lines: messages, reactions and time range. */
export function describeGroupLogFile(path: string): {
  entries: number;
  reactions: number;
  oldest?: string;
  newest?: string;
} {
  let entries = 0;
  let reactions = 0;
  let oldest = Number.POSITIVE_INFINITY;
  let newest = Number.NEGATIVE_INFINITY;
  for (const line of readLines(path)) {
    const t = entryTime(line);
    if (t === undefined) {
      continue;
    }
    entries += 1;
    if (isReactionLine(line)) {
      reactions += 1;
    }
    oldest = Math.min(oldest, t);
    newest = Math.max(newest, t);
  }
  if (entries === 0) {
    return { entries: 0, reactions: 0 };
  }
  return { entries, reactions, oldest: new Date(oldest).toISOString(), newest: new Date(newest).toISOString() };
}

/** Group log files of all accounts in the state dir (or the test override). */
export function listGroupLogPaths(): string[] {
  if (testGroupLogPath) {
    return existsSync(testGroupLogPath) ? [testGroupLogPath] : [];
  }
  const dir = pluginStateDir();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.startsWith(GROUP_LOG_BASENAME) && n.endsWith(".jsonl"))
    .sort()
    .map((n) => join(dir, n));
}

/** Prune one account's log now (called at channel start). */
export function pruneGroupLog(accountId: string | undefined, limits: GroupLogLimits, now = Date.now()): void {
  pruneGroupLogFile(getGroupLogPath(accountId), limits, now);
}

/**
 * Append a group message to the digest log. The line is appended, never the
 * whole file rewritten. A prune pass runs on the first write, at most every
 * GROUP_LOG_PRUNE_INTERVAL_MS after that, and at once when the file is over
 * maxBytes. Throws on I/O errors; callers must catch (never into the gateway).
 */
export function appendGroupLogEntry(
  entry: GroupLogEntry,
  accountId?: string,
  limits: GroupLogLimits = resolveGroupLogLimits(),
  now = Date.now(),
): void {
  const path = getGroupLogPath(accountId);
  const payload: GroupLogEntry = { ...entry };
  if (accountId && accountId !== "default") {
    payload.accountId = accountId;
  }
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
  const last = lastPruneAt.get(path);
  if (
    last === undefined ||
    now - last >= GROUP_LOG_PRUNE_INTERVAL_MS ||
    statSync(path).size > limits.maxBytes
  ) {
    pruneGroupLogFile(path, limits, now);
  }
}

/** @internal Read all entries for tests/debugging. */
export function readGroupLogEntries(accountId?: string): GroupLogEntry[] {
  const entries: GroupLogEntry[] = [];
  for (const line of readLines(getGroupLogPath(accountId))) {
    try {
      entries.push(JSON.parse(line) as GroupLogEntry);
    } catch {
      // Drop corrupt lines rather than failing the whole read.
    }
  }
  return entries;
}

/** @internal Reset the test path and in-memory state; does not delete the persisted file. */
export function resetGroupLogStateForTests(): void {
  testGroupLogPath = undefined;
  lastPruneAt.clear();
}
