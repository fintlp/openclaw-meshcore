/**
 * In-memory recent-DM history: the replay check's fallback when the
 * durability store is unavailable (B-49, in step with openclaw-meshtastic's
 * DM replay history).
 *
 * Covers DMs, group messages and native commands (despite the file name).
 *
 * The durability store drops duplicate and replayed DMs by their dedupe key.
 * When the store is off (durability.enabled false, or it failed to open) or
 * degraded (a SQLite call failed), its duplicate lookup answers "not found",
 * so a recorded DM re-sent on air would be admitted again. This module keeps
 * the dedupe keys of DMs that reached dispatch, in memory, and the inbound
 * path consults it ONLY while the store is unavailable. With a healthy store
 * the store stays the single source of truth, so its redelivery of a failed
 * first attempt is unchanged.
 *
 * Recorded before dispatch: while the store is unavailable, a retry after a
 * failed dispatch is dropped instead of run twice (fail closed). A healthy
 * store keeps its own redelivery.
 *
 * Bounds: entries live 30 days (the store's retention), at most 10 000 per
 * account and 1 000 per sender; the oldest entry goes first. Memory only: a
 * restart with a broken store starts empty (documented limit).
 */

export const RECENT_DM_RETENTION_MS = 30 * 86_400_000;
export const RECENT_DM_MAX_ENTRIES = 10_000;
export const RECENT_DM_MAX_PER_SENDER = 1_000;

type Entry = { sender: string; at: number };
type AccountHistory = { entries: Map<string, Entry>; perSender: Map<string, number> };

const histories = new Map<string, AccountHistory>();

function historyFor(accountId: string): AccountHistory {
  let h = histories.get(accountId);
  if (!h) {
    h = { entries: new Map(), perSender: new Map() };
    histories.set(accountId, h);
  }
  return h;
}

function remove(h: AccountHistory, key: string): void {
  const entry = h.entries.get(key);
  if (!entry) return;
  h.entries.delete(key);
  const n = (h.perSender.get(entry.sender) ?? 1) - 1;
  if (n <= 0) h.perSender.delete(entry.sender);
  else h.perSender.set(entry.sender, n);
}

function prune(h: AccountHistory, now: number): void {
  const cutoff = now - RECENT_DM_RETENTION_MS;
  for (const [key, entry] of h.entries) {
    if (entry.at >= cutoff) break; // insertion order: the rest are newer
    remove(h, key);
  }
}

/** Remember a DM that reached dispatch. */
export function recordRecentDm(params: {
  accountId: string;
  dedupeKey: string;
  senderNodeId: string;
  nowMs?: number;
}): void {
  const now = params.nowMs ?? Date.now();
  const h = historyFor(params.accountId);
  prune(h, now);
  if (h.entries.has(params.dedupeKey)) return;
  h.entries.set(params.dedupeKey, { sender: params.senderNodeId, at: now });
  h.perSender.set(params.senderNodeId, (h.perSender.get(params.senderNodeId) ?? 0) + 1);
  while ((h.perSender.get(params.senderNodeId) ?? 0) > RECENT_DM_MAX_PER_SENDER) {
    let evicted = false;
    for (const [key, entry] of h.entries) {
      if (entry.sender === params.senderNodeId) {
        remove(h, key);
        evicted = true;
        break;
      }
    }
    if (!evicted) break;
  }
  while (h.entries.size > RECENT_DM_MAX_ENTRIES) {
    const oldest = h.entries.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    remove(h, oldest);
  }
}

/** True when this DM dedupe key reached dispatch within the retention window. */
export function hasRecentDm(params: { accountId: string; dedupeKey: string; nowMs?: number }): boolean {
  const h = histories.get(params.accountId);
  if (!h) return false;
  prune(h, params.nowMs ?? Date.now());
  return h.entries.has(params.dedupeKey);
}

export function resetRecentDmsForTests(): void {
  histories.clear();
}
