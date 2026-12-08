/**
 * DM replay guard (issue #132): a per-contact high-water mark of sender
 * timestamps.
 *
 * Why: the companion firmware remembers only the last 160 packet hashes
 * (SimpleMeshTables MAX_PACKET_HASHES) and does not check DM timestamps, and
 * the durability dedupe window is 24 h. A DM recorded off the air and sent
 * again later than that would otherwise be accepted again, under the real
 * sender's identity.
 *
 * Rule: for each contact (full 32-byte public key) we keep the newest sender
 * timestamp admitted so far. A live DM whose timestamp is more than
 * DM_REPLAY_WINDOW_MS older than that mark is refused. Mesh retransmits keep
 * their original timestamp and are handled by the dedupe window, so they are
 * never refused here.
 *
 * Forged far-future timestamps: the DM MAC is only 2 bytes, so a random
 * forgery passes about k times in 65,536, and its timestamp is random (often
 * decades ahead). A mark raised to such a value would lock the real contact
 * out. So the mark never rises above gateway time plus
 * DM_REPLAY_FUTURE_CLAMP_MS, and the comparison also uses the clamped mark.
 * Result: a contact whose clock is within 23 h of the gateway clock is never
 * refused, whatever was admitted before.
 *
 * Storage: one small JSON file per account in the plugin state dir, mode
 * 0600, written atomically (temp file plus rename), at most
 * DM_REPLAY_MAX_CONTACTS entries (least recently raised evicted first). A
 * missing, unreadable or corrupt file starts an empty map with one log line;
 * a failed write is logged once and the in-memory map keeps working.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pluginStateDir } from "./state-dir.js";

/** Refuse a DM whose sender timestamp is this much older than the contact's mark. Same as the durability dedupe window. */
export const DM_REPLAY_WINDOW_MS = 86_400_000;
/** The mark never rises above gateway time plus this. */
export const DM_REPLAY_FUTURE_CLAMP_MS = 3_600_000;
/** Max contacts kept per account. */
export const DM_REPLAY_MAX_CONTACTS = 2_000;
/** Files larger than this are treated as corrupt and not parsed. */
const MAX_FILE_BYTES = 1_048_576;
/** Dead-letter reason for a refused live DM (durability store). */
export const DM_REPLAY_DEAD_LETTER_REASON = "dm-replay-stale-timestamp";

const FILE_VERSION = 1;
const FULL_KEY_RE = /^[0-9a-f]{64}$/;

type Entry = { mark: number; at: number };
type AccountState = { path: string; entries: Map<string, Entry> };

const states = new Map<string, AccountState>();
let testPath: string | undefined;
let writeFailureWarned = false;

/** @internal Test-only path override (applies to every account); also resets in-memory state. */
export function setDmReplayGuardPathForTests(path: string | undefined): void {
  testPath = path;
  resetDmReplayGuardForTests();
}

/** @internal Test-only: forget all in-memory marks (the file is left alone). */
export function resetDmReplayGuardForTests(): void {
  states.clear();
  writeFailureWarned = false;
  refusalLogs.clear();
}

export function getDmReplayGuardPath(accountId?: string): string {
  if (testPath) {
    return testPath;
  }
  const base = `${pluginStateDir()}/meshcore-dm-replay`;
  // Default account keeps the plain filename, like the other state files.
  return accountId && accountId !== "default" ? `${base}.${accountId}.json` : `${base}.json`;
}

function loadState(accountId: string, log: (msg: string) => void): AccountState {
  const path = getDmReplayGuardPath(accountId);
  const cached = states.get(accountId);
  if (cached && cached.path === path) {
    return cached;
  }
  const entries = new Map<string, Entry>();
  let raw: string | undefined;
  try {
    if (statSync(path).size > MAX_FILE_BYTES) {
      log(`meshcore: dm replay guard file ${path} is larger than ${MAX_FILE_BYTES} bytes; ignored, starting with no marks`);
    } else {
      raw = readFileSync(path, "utf8");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      log(`meshcore: dm replay guard file ${path} unreadable (${err instanceof Error ? err.message : String(err)}); starting with no marks`);
    }
  }
  if (raw !== undefined) {
    try {
      const parsed = JSON.parse(raw) as { version?: unknown; contacts?: unknown };
      if (parsed?.version !== FILE_VERSION || typeof parsed.contacts !== "object" || parsed.contacts === null) {
        throw new Error("unexpected format");
      }
      for (const [key, value] of Object.entries(parsed.contacts as Record<string, unknown>)) {
        const v = value as { mark?: unknown; at?: unknown } | null;
        if (
          FULL_KEY_RE.test(key) &&
          v !== null && typeof v === "object" &&
          typeof v.mark === "number" && Number.isFinite(v.mark) &&
          typeof v.at === "number" && Number.isFinite(v.at)
        ) {
          entries.set(key, { mark: v.mark, at: v.at });
        }
      }
      evictOverCap(entries);
    } catch (err) {
      entries.clear();
      log(`meshcore: dm replay guard file ${path} is corrupt (${err instanceof Error ? err.message : String(err)}); starting with no marks, the file is rewritten on the next admitted DM`);
    }
  }
  const state = { path, entries };
  states.set(accountId, state);
  return state;
}

function evictOverCap(entries: Map<string, Entry>): void {
  if (entries.size <= DM_REPLAY_MAX_CONTACTS) {
    return;
  }
  const sorted = [...entries.entries()].sort((a, b) => a[1].at - b[1].at);
  for (const [key] of sorted.slice(0, entries.size - DM_REPLAY_MAX_CONTACTS)) {
    entries.delete(key);
  }
}

function persist(state: AccountState, log: (msg: string) => void): void {
  const contacts: Record<string, Entry> = {};
  for (const [key, entry] of state.entries) {
    contacts[key] = entry;
  }
  const tmpPath = `${state.path}.tmp`;
  try {
    mkdirSync(dirname(state.path), { recursive: true });
    rmSync(tmpPath, { force: true });
    writeFileSync(tmpPath, `${JSON.stringify({ version: FILE_VERSION, contacts })}\n`, { mode: 0o600 });
    renameSync(tmpPath, state.path);
  } catch (err) {
    if (!writeFailureWarned) {
      writeFailureWarned = true;
      log(`meshcore: dm replay guard write failed (${err instanceof Error ? err.message : String(err)}); marks stay in memory until restart`);
    }
  }
}

export type DmReplayVerdict =
  | { kind: "admit" }
  | { kind: "stale"; senderTs: number; mark: number };

/**
 * Check a live DM against the contact's mark and, when admitted, raise the
 * mark. Never call this for the plugin's own durability replay: those rows
 * were checked when they first arrived.
 */
export function checkDmReplayGuard(params: {
  accountId: string;
  fullKey: string;
  /** Sender timestamp in ms (untrusted sender clock). */
  senderTs: number;
  now?: number;
  log?: (msg: string) => void;
}): DmReplayVerdict {
  const log = params.log ?? (() => {});
  const key = params.fullKey.toLowerCase();
  if (!FULL_KEY_RE.test(key) || !Number.isFinite(params.senderTs)) {
    return { kind: "admit" };
  }
  const now = params.now ?? Date.now();
  const ceiling = now + DM_REPLAY_FUTURE_CLAMP_MS;
  const state = loadState(params.accountId, log);
  const entry = state.entries.get(key);
  if (entry) {
    // Clamp on read too, so a mark written while the gateway clock was far
    // ahead cannot lock a correctly clocked contact out.
    const mark = Math.min(entry.mark, ceiling);
    if (params.senderTs < mark - DM_REPLAY_WINDOW_MS) {
      return { kind: "stale", senderTs: params.senderTs, mark };
    }
  }
  const candidate = Math.min(params.senderTs, ceiling);
  if (!entry || candidate > entry.mark) {
    state.entries.delete(key);
    state.entries.set(key, { mark: candidate, at: now });
    evictOverCap(state.entries);
    persist(state, log);
  }
  return { kind: "admit" };
}

const refusalLogs = new Map<string, { at: number; suppressed: number }>();

function formatAge(ms: number): string {
  const hours = ms / 3_600_000;
  if (hours < 48) {
    return `${Math.round(hours)} h`;
  }
  return `${Math.round(hours / 24)} days`;
}

/**
 * The refusal log line: distinct prefix, throttled to one line per account and
 * contact per minute (with a suppressed count). It explains both causes.
 */
export function logDmReplayRefusal(params: {
  log: (msg: string) => void;
  accountId: string;
  fingerprint: string;
  verdict: { senderTs: number; mark: number };
  now?: number;
}): void {
  const now = params.now ?? Date.now();
  const key = params.accountId + ":" + params.fingerprint;
  const prior = refusalLogs.get(key);
  if (prior && now - prior.at < 60_000) {
    prior.suppressed += 1;
    return;
  }
  if (refusalLogs.size > 1_000) {
    refusalLogs.clear();
  }
  const suppressed = prior?.suppressed ?? 0;
  refusalLogs.set(key, { at: now, suppressed: 0 });
  const iso = (t: number) => {
    const d = new Date(t);
    return Number.isNaN(d.getTime()) ? String(t) : d.toISOString();
  };
  params.log(
    "meshcore: dm-replay-refused account=" + params.accountId +
      " fingerprint=" + params.fingerprint +
      " senderTs=" + iso(params.verdict.senderTs) +
      " newestAdmitted=" + iso(params.verdict.mark) +
      " behind=" + formatAge(params.verdict.mark - params.verdict.senderTs) +
      ". The DM timestamp is more than 24 h older than the newest DM already admitted from this contact." +
      " Either an old DM was recorded and sent again (replay), or the sender's clock jumped back" +
      " (for example a node without a clock source that rebooted and has not had its time set)." +
      " In the second case this contact's DMs are refused until its clock is set correctly." +
      " suppressed=" + suppressed,
  );
}
