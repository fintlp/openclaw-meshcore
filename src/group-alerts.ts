import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanMeshText } from "./mesh-text.js";
import { pluginStateDir } from "./state-dir.js";

/**
 * Keyword alerts on monitored channels (#166, port of openclaw-meshtastic #133), off by default.
 *
 * A group text that was just written to the group log is checked against the
 * configured keywords. A hit is appended to a small alert feed file next to the
 * group log. An OpenClaw stream automation follows that file (tail -F) and
 * forwards each hit to a chat the owner chose. The plugin itself never sends
 * anything and never wakes an agent.
 *
 * The feed is a separate file because the group log is rewritten (temp file
 * plus rename) on every prune pass, and a follower would replay the whole log
 * each time. The feed is only ever appended to; when it is too large or holds
 * expired entries it is deleted and started fresh, which tail -F handles as a
 * new file without replaying old lines.
 */

const GROUP_ALERT_BASENAME = "meshcore-group-alerts";

export const DEFAULT_GROUP_ALERT_MAX_PER_HOUR = 6;
/** The feed is a hand-off queue, not an archive: start a new file past this size. */
export const GROUP_ALERT_FEED_MAX_BYTES = 256 * 1024;
const DUPLICATE_WINDOW_MS = 10 * 60_000;
const HOUR_MS = 3_600_000;
const MAX_TRACKED_TEXTS = 256;

export type GroupAlertPolicy = {
  enabled: boolean;
  keywords: string[];
  /** MeshCore channel indices to watch; empty means every monitored channel. */
  channels: Set<number>;
  maxPerHour: number;
};

export function resolveGroupAlertPolicy(config?: {
  enabled?: boolean;
  keywords?: string[];
  channels?: number[];
  maxPerHour?: number;
}): GroupAlertPolicy {
  const keywords = [
    ...new Set(
      (config?.keywords ?? [])
        .map((k) => normalizeForMatch(k))
        .filter((k) => k.length > 0),
    ),
  ];
  return {
    enabled: config?.enabled === true && keywords.length > 0,
    keywords,
    channels: new Set(config?.channels ?? []),
    maxPerHour: config?.maxPerHour ?? DEFAULT_GROUP_ALERT_MAX_PER_HOUR,
  };
}

/**
 * Hidden characters removed, NFKC, lower case, whitespace collapsed. Emoji
 * variants count as the same emoji: variation selectors, joiners and skin
 * tones are dropped. Used for keywords and message text alike.
 */
export function normalizeForMatch(value: string): string {
  return cleanMeshText(value)
    .normalize("NFKC")
    .replace(/[\u200c\u200d\ufe0e\ufe0f]|\p{Emoji_Modifier}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Scripts where a word has no reliable boundary: written without spaces
 * (Chinese, Japanese, Thai, Lao, Khmer, Burmese) or with particles and
 * prefixes attached to the word (Korean, Arabic, Hebrew). A keyword edge in
 * one of these, or an emoji edge, matches anywhere in the text.
 */
const NO_BOUNDARY =
  "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}\\p{Script=Lao}" +
  "\\p{Script=Khmer}\\p{Script=Myanmar}\\p{Script=Hangul}\\p{Script=Arabic}\\p{Script=Hebrew}" +
  "\\p{Extended_Pictographic}\\p{Regional_Indicator}]";
const STARTS_WITHOUT_BOUNDARY = new RegExp(`^${NO_BOUNDARY}`, "u");
const ENDS_WITHOUT_BOUNDARY = new RegExp(`${NO_BOUNDARY}\\p{M}*$`, "u");

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const matcherCache = new Map<string, RegExp>();

function keywordMatcher(keyword: string): RegExp {
  let re = matcherCache.get(keyword);
  if (!re) {
    // Whole words only: "rain" matches "Rain tonight" but not "training".
    // \p{M}: a vowel sign or accent continues the word (Hindi, for example).
    const before = STARTS_WITHOUT_BOUNDARY.test(keyword) ? "" : "(?<![\\p{L}\\p{N}\\p{M}])";
    const after = ENDS_WITHOUT_BOUNDARY.test(keyword) ? "" : "(?![\\p{L}\\p{N}\\p{M}])";
    re = new RegExp(`${before}${escapeRegExp(keyword)}${after}`, "u");
    if (matcherCache.size > 512) {
      matcherCache.clear();
    }
    matcherCache.set(keyword, re);
  }
  return re;
}

/** Keywords (normalized) found in the text, in configured order. Message text only. */
export function matchKeywords(text: string, keywords: readonly string[]): string[] {
  const haystack = normalizeForMatch(text);
  if (!haystack) {
    return [];
  }
  return keywords.filter((k) => keywordMatcher(k).test(haystack));
}

export type GroupAlertDecision =
  | { action: "write"; suppressedBefore: number }
  | { action: "skip"; reason: "off" | "channel" | "no-match" | "duplicate" | "rate-limited" };

/**
 * Channel scope, keyword match, duplicate text and per-hour cap. Bounded memory.
 * A message over the cap is counted, and the next alert that is written carries
 * the count so the owner learns that matches were held back.
 */
export class GroupAlertGate {
  private readonly sent: number[] = [];
  private readonly recentTexts = new Map<string, number>();
  private suppressed = 0;

  constructor(
    private readonly policy: GroupAlertPolicy,
    private readonly now: () => number = Date.now,
  ) {}

  decide(meshChannel: number, text: string): { decision: GroupAlertDecision; keywords: string[] } {
    if (!this.policy.enabled) {
      return { decision: { action: "skip", reason: "off" }, keywords: [] };
    }
    if (this.policy.channels.size > 0 && !this.policy.channels.has(meshChannel)) {
      return { decision: { action: "skip", reason: "channel" }, keywords: [] };
    }
    const keywords = matchKeywords(text, this.policy.keywords);
    if (keywords.length === 0) {
      return { decision: { action: "skip", reason: "no-match" }, keywords };
    }
    const at = this.now();
    const textKey = normalizeForMatch(text);
    const seen = this.recentTexts.get(textKey);
    if (seen !== undefined && at - seen < DUPLICATE_WINDOW_MS) {
      return { decision: { action: "skip", reason: "duplicate" }, keywords };
    }
    this.recentTexts.delete(textKey);
    this.recentTexts.set(textKey, at);
    if (this.recentTexts.size > MAX_TRACKED_TEXTS) {
      const oldest = this.recentTexts.keys().next().value;
      if (oldest !== undefined) {
        this.recentTexts.delete(oldest);
      }
    }
    while (this.sent.length > 0 && at - this.sent[0]! >= HOUR_MS) {
      this.sent.shift();
    }
    if (this.sent.length >= this.policy.maxPerHour) {
      this.suppressed += 1;
      return { decision: { action: "skip", reason: "rate-limited" }, keywords };
    }
    this.sent.push(at);
    const suppressedBefore = this.suppressed;
    this.suppressed = 0;
    return { decision: { action: "write", suppressedBefore }, keywords };
  }
}

export type GroupAlertEntry = {
  ts: string;
  channel: string;
  /** First 6 bytes of the sender public key as 12 lowercase hex chars, if known. */
  senderPubkeyPrefix?: string;
  name?: string;
  keywords: string[];
  text: string;
  /** Matches held back by the per-hour cap since the previous alert. */
  suppressed?: number;
  accountId?: string;
};

let testFeedPath: string | undefined;

/** @internal Test-only path override. */
export function setGroupAlertFeedPathForTests(path: string | undefined): void {
  testFeedPath = path;
}

export function getGroupAlertFeedPath(accountId?: string): string {
  if (testFeedPath) {
    return testFeedPath;
  }
  const base = join(pluginStateDir(), GROUP_ALERT_BASENAME);
  return accountId && accountId !== "default" ? `${base}.${accountId}.jsonl` : `${base}.jsonl`;
}

function oldestEntryTime(path: string): number | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  const first = text.split("\n").find((line) => line.trim().length > 0);
  if (!first) {
    return undefined;
  }
  try {
    const t = Date.parse((JSON.parse(first) as { ts?: string }).ts ?? "");
    return Number.isFinite(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Delete the feed when it is too large or its oldest entry is past retention.
 * Every feed entry is also in the group log, and a follower has already read
 * it, so nothing is lost. Never rewrites the file in place.
 */
export function pruneGroupAlertFeed(accountId: string | undefined, retentionHours: number, now = Date.now()): void {
  const path = getGroupAlertFeedPath(accountId);
  if (!existsSync(path)) {
    return;
  }
  const size = statSync(path).size;
  const oldest = oldestEntryTime(path);
  const expired = oldest === undefined ? size > 0 : now - oldest > retentionHours * HOUR_MS;
  if (size >= GROUP_ALERT_FEED_MAX_BYTES || expired) {
    rmSync(path, { force: true });
  }
}

/** Append one alert. Throws on I/O errors; callers must catch. */
export function appendGroupAlert(entry: GroupAlertEntry, accountId?: string): void {
  const path = getGroupAlertFeedPath(accountId);
  const payload: GroupAlertEntry = { ...entry };
  if (accountId && accountId !== "default") {
    payload.accountId = accountId;
  }
  if (!payload.suppressed) {
    delete payload.suppressed;
  }
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path) && statSync(path).size >= GROUP_ALERT_FEED_MAX_BYTES) {
    rmSync(path, { force: true });
  }
  appendFileSync(path, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
}

/** Delete the alert feeds of all accounts (owner-approved clearing). Returns the number of files removed. */
export function removeGroupAlertFeeds(): number {
  if (testFeedPath) {
    const had = existsSync(testFeedPath);
    rmSync(testFeedPath, { force: true });
    return had ? 1 : 0;
  }
  const dir = pluginStateDir();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (name.startsWith(GROUP_ALERT_BASENAME) && name.endsWith(".jsonl")) {
      rmSync(join(dir, name), { force: true });
      removed += 1;
    }
  }
  return removed;
}
