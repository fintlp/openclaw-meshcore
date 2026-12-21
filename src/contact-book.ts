import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import {
  bytesToHex,
  hexToBytes,
  MESHCORE_PUBKEY_LENGTH,
  MESHCORE_PUBKEY_PREFIX_LENGTH,
} from "./protocol.js";
import { cleanMeshName } from "./mesh-text.js";
import { pluginStateDir } from "./state-dir.js";

/**
 * MeshCore advert/contact metadata persisted as a local contact book.
 *
 * The NewAdvert push frame (0x8A) exposes the full set of fields captured here.
 * Lat/Lon are stored as the raw Int32 values emitted by the firmware. Per the
 * MeshCore Companion Protocol documentation, the wire values are fixed-point
 * coordinates scaled by 1e6 (i.e. degrees = raw / 1e6):
 * https://docs.meshcore.io/companion_protocol/
 *
 * The persisted v2 file also includes `lat` and `lon` in decimal degrees so
 * consumers can read coordinates without knowing the fixed-point scaling.
 *
 * Issue #11: contact book: capture full advert metadata.
 * Issue #12: contact book: decimal-degree coordinates.
 */
export type ContactSource = "advert" | "contact-sync";

export type ContactIdentityBasis = "firmware-advert-verified" | "unknown";

export type ContactBookEntry = {
  publicKey: Uint8Array;
  type: number;
  flags: number;
  outPathLen: number;
  outPath: Uint8Array;
  advName: string;
  lastAdvert: number;
  advLat: number;
  advLon: number;
  /** Latitude in decimal degrees (advLat / 1e6). Not persisted separately; derived on write. */
  lat?: number;
  /** Longitude in decimal degrees (advLon / 1e6). Not persisted separately; derived on write. */
  lon?: number;
  lastMod: number;
  lastHeardAt: number;
  /** How this contact was first discovered. */
  source: ContactSource;
  /** Epoch seconds when this contact was first seen by this gateway. */
  discoveredAt: number;
  /**
   * Trust basis for the public-key identity.
   *
   * - "firmware-advert-verified": learned from an Advert/NewAdvert push or a
   *   contact-sync response. Adverts are signed and verified by the radio
   *   firmware before admission; contact-sync returns the node's own contact
   *   table, which is populated from verified adverts.
   * - "unknown": source could not be determined (legacy migration, malformed
   *   row, or SelfInfo which is not an advert/contact-sync source).
   *
   * Note: MeshCore contact records do not expose a manual-add marker in their
   * type/flags fields, so manually-added contacts are indistinguishable here
   * and currently fall under "firmware-advert-verified" when they arrive via
   * contact-sync. Issue #31 cycle 2 verified this against meshcore.js 1.15.0.
   */
  identityBasis: ContactIdentityBasis;
};

/** Contacts keyed by accountId, then by full 64-character pubkey hex. */
const contactBooks = new Map<string, Map<string, ContactBookEntry>>();
/**
 * Legacy rows loaded from pre-accountId state files. They are adopted by the
 * first account that looks them up or remembers them, so a single-account
 * production file migrates seamlessly into the per-account model.
 */
const legacyContacts = new Map<string, ContactBookEntry>();
let cacheLoaded = false;

let testContactBookPath: string | undefined;

function getAccountMap(accountId: string): Map<string, ContactBookEntry> {
  let map = contactBooks.get(accountId);
  if (!map) {
    map = new Map();
    contactBooks.set(accountId, map);
  }
  return map;
}

function getContactBookPath(): string {
  return (
    testContactBookPath ??
    process.env.MESHCORE_ADVERT_CACHE_PATH ??
    `${pluginStateDir()}/meshcore-advert-contacts.json`
  );
}

/** @internal Test-only path override; avoids env-var races across parallel test files. */
export function setContactBookPathForTests(path: string | undefined): void {
  testContactBookPath = path;
}

const EMPTY_PATH = new Uint8Array(64);

function convertToUint8Array(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (Array.isArray(value)) {
    return new Uint8Array(value);
  }
  if (value && typeof value === "object" && "buffer" in value) {
    return new Uint8Array((value as ArrayBufferView).buffer);
  }
  return new Uint8Array(0);
}

function normalizeOutPath(value: unknown): Uint8Array {
  const bytes = convertToUint8Array(value);
  if (bytes.length === 64) {
    return bytes;
  }
  const padded = new Uint8Array(64);
  padded.set(bytes.slice(0, 64));
  return padded;
}

function publicKeyHexFromBytes(publicKey: Uint8Array): string | undefined {
  const hex = bytesToHex(publicKey).toLowerCase();
  return hex.length === MESHCORE_PUBKEY_LENGTH * 2 ? hex : undefined;
}

type PersistedContactV2 = {
  publicKeyHex: string;
  accountId?: string;
  type: number;
  flags: number;
  outPathLen: number;
  outPathHex: string;
  advName: string;
  lastAdvert: number;
  advLat: number;
  advLon: number;
  /** Latitude in decimal degrees (advLat / 1e6). */
  lat: number;
  /** Longitude in decimal degrees (advLon / 1e6). */
  lon: number;
  lastMod: number;
  lastHeardAt: number;
  /** How this contact was first discovered. */
  source: ContactSource;
  /** Epoch seconds when this contact was first seen by this gateway. */
  discoveredAt: number;
  /** Trust basis for the public-key identity. */
  identityBasis: ContactIdentityBasis;
};

type ContactBookFileV2 = {
  version: 2;
  contacts: PersistedContactV2[];
};

type ContactBookFileV1 = Array<{
  publicKeyHex?: string;
  name?: string;
}>;

function isV1File(data: unknown): data is ContactBookFileV1 {
  return Array.isArray(data);
}

function isV2File(data: Record<string, unknown>): data is ContactBookFileV2 {
  // Strict version check: any malformed version (non-number, != 2) is treated
  // as unrecoverable rather than partially parsed.
  return data.version === 2 && Array.isArray(data.contacts);
}

function migrateV1Row(row: { publicKeyHex?: string; name?: string }): ContactBookEntry | undefined {
  const hex =
    typeof row?.publicKeyHex === "string" ? row.publicKeyHex.toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    return undefined;
  }
  return {
    publicKey: hexToBytes(hex),
    type: 0,
    flags: 0,
    // Legacy rows predate path tracking: the path is unknown (-1), not
    // direct, until a contact sync confirms it.
    outPathLen: -1,
    outPath: new Uint8Array(64),
    advName: typeof row.name === "string" ? cleanMeshName(row.name) : "",
    lastAdvert: 0,
    advLat: 0,
    advLon: 0,
    lastMod: 0,
    lastHeardAt: 0,
    source: "contact-sync",
    discoveredAt: Math.floor(Date.now() / 1000),
    identityBasis: "unknown",
  };
}

function parseOutPathHex(outPathHex: unknown): Uint8Array {
  if (typeof outPathHex !== "string" || !/^[0-9a-f]{128}$/iu.test(outPathHex)) {
    return EMPTY_PATH;
  }
  try {
    return normalizeOutPath(hexToBytes(outPathHex));
  } catch (error) {
    console.error(`[meshcore contact-book] discarding malformed outPathHex: ${String(error)}`);
    return EMPTY_PATH;
  }
}

function rowToEntry(row: PersistedContactV2): ContactBookEntry | undefined {
  const hex =
    typeof row?.publicKeyHex === "string" ? row.publicKeyHex.toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    return undefined;
  }
  try {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const lastAdvert = Number(row.lastAdvert ?? 0);
    const source: ContactSource = row.source === "advert" ? "advert" : "contact-sync";
    // discoveredAt and lastHeardAt are gateway-clock ages for contact expiry.
    // Neither may lie in the future: the lastAdvert fallback is the sender's
    // clock, and a wrong gateway clock could have stamped a later time.
    // Either would keep the row from ever expiring.
    const discoveredAt = Math.min(
      typeof row.discoveredAt === "number" && Number.isFinite(row.discoveredAt) && row.discoveredAt > 0
        ? row.discoveredAt
        : (lastAdvert > 0 ? lastAdvert : nowSeconds),
      nowSeconds,
    );
    const storedLastHeardAt = Number(row.lastHeardAt ?? 0);
    const lastHeardAt = Number.isFinite(storedLastHeardAt)
      ? Math.min(storedLastHeardAt, nowSeconds)
      : 0;
    const identityBasis: ContactIdentityBasis =
      row.identityBasis === "firmware-advert-verified" ? "firmware-advert-verified" : "unknown";
    return {
      publicKey: hexToBytes(hex),
      type: Number(row.type ?? 0),
      flags: Number(row.flags ?? 0),
      // Rows old enough to lack the column never had a confirmed path:
      // unknown (-1), not direct (0).
      outPathLen: Number(row.outPathLen ?? -1),
      outPath: parseOutPathHex(row.outPathHex),
      advName: cleanMeshName(String(row.advName ?? "")),
      lastAdvert,
      advLat: Number(row.advLat ?? 0),
      advLon: Number(row.advLon ?? 0),
      lastMod: Number(row.lastMod ?? 0),
      lastHeardAt,
      source,
      discoveredAt,
      identityBasis,
    };
  } catch (error) {
    console.error(`[meshcore contact-book] skipping corrupt contact row ${hex}: ${String(error)}`);
    return undefined;
  }
}

function toDecimalDegrees(raw: number): number {
  return raw / 1e6;
}

function loadV2File(file: ContactBookFileV2): void {
  for (const row of file.contacts) {
    const entry = rowToEntry(row);
    if (!entry) {
      continue;
    }
    const hex = bytesToHex(entry.publicKey).toLowerCase();
    if (typeof row.accountId === "string" && row.accountId !== "") {
      getAccountMap(row.accountId).set(hex, entry);
    } else {
      // Rows without an accountId belong to the legacy bucket and will be
      // adopted by the first account that touches them.
      legacyContacts.set(hex, entry);
    }
  }
}

/**
 * Move a legacy entry into the given account's contact book. This is the lazy
 * migration path for pre-accountId state files.
 */
function adoptLegacyEntry(
  hex: string,
  accountId: string,
): ContactBookEntry | undefined {
  const legacy = legacyContacts.get(hex);
  if (!legacy) {
    return undefined;
  }
  legacyContacts.delete(hex);
  getAccountMap(accountId).set(hex, legacy);
  return legacy;
}

function loadContacts(): void {
  try {
    const data = JSON.parse(readFileSync(getContactBookPath(), "utf8")) as unknown;
    if (isV1File(data)) {
      for (const row of data) {
        const entry = migrateV1Row(row);
        if (entry) {
          legacyContacts.set(bytesToHex(entry.publicKey).toLowerCase(), entry);
        }
      }
      // Persist the migrated data immediately so we don't re-migrate next run.
      // Migration is a storage-format upgrade, not a contact-book change:
      // write WITHOUT emitting. Every migrated row lands in the legacy bucket
      // (no accountId), so a change event here could only carry accountId=
      // undefined — which made discovery-summary write a permanently-stale
      // cross-account meshcore-discovery.json on multi-account installs.
      // Scoped notifications happen when an account adopts a legacy row on
      // first touch (rememberContact → persistContacts(accountId)).
      writeContactsToDisk();
      return;
    }
    if (data && typeof data === "object" && isV2File(data as Record<string, unknown>)) {
      loadV2File(data as ContactBookFileV2);
    }
  } catch {
    // Missing or unreadable cache file is fine — it refills from adverts.
  }
}

function ensureLoaded(): void {
  if (cacheLoaded) {
    return;
  }
  cacheLoaded = true;
  loadContacts();
}

/**
 * Details of one contact-book change. capEvictedKeys lists the public keys
 * (lowercase hex) removed by contactBookMaxEntries. Contacts removed by
 * contactBookExpiryDays are not listed: their other state (identity-binding
 * history) is kept, so it is still there when the contact comes back.
 */
export type ContactBookChange = {
  capEvictedKeys: readonly string[];
};

type ContactBookChangeListener = (accountId?: string, change?: ContactBookChange) => void;
const changeListeners: ContactBookChangeListener[] = [];

/** @internal Register a callback invoked after each contact-book change (once per batch). */
export function onContactBookChange(listener: ContactBookChangeListener): () => void {
  changeListeners.push(listener);
  return () => {
    const index = changeListeners.indexOf(listener);
    if (index >= 0) {
      changeListeners.splice(index, 1);
    }
  };
}

function emitContactBookChange(accountId?: string, change?: ContactBookChange): void {
  for (const listener of changeListeners) {
    try {
      listener(accountId, change);
    } catch {
      // best-effort: a failed listener must not break persistence
    }
  }
}

function atomicWriteJson(path: string, data: unknown): void {
  const tmpPath = `${path}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  // Pretty-printed like every other JSON state file (node-status, discovery
  // summary): these files are operator/agent-readable surfaces (#37).
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmpPath, path);
}

/** Returns the keys (lowercase hex) it removed. */
function evictStalestAdvertContact(map: Map<string, ContactBookEntry>, maxEntries: number): string[] {
  if (maxEntries <= 0 || map.size <= maxEntries) {
    return [];
  }
  const evictionPool: ContactBookEntry[] = [];
  for (const entry of map.values()) {
    if (entry.source === "advert") {
      evictionPool.push(entry);
    }
  }
  if (evictionPool.length === 0) {
    // All remaining entries are contact-sync sourced; never evict them.
    return [];
  }
  evictionPool.sort((a, b) => {
    if (a.lastAdvert !== b.lastAdvert) {
      return a.lastAdvert - b.lastAdvert;
    }
    return a.discoveredAt - b.discoveredAt;
  });
  const evictCount = Math.min(evictionPool.length, map.size - maxEntries);
  const evicted: string[] = [];
  for (let i = 0; i < evictCount; i++) {
    const hex = publicKeyHexFromBytes(evictionPool[i].publicKey);
    if (hex) {
      map.delete(hex);
      evicted.push(hex);
    }
  }
  return evicted;
}

function writeContactsToDisk(): void {
  const path = getContactBookPath();
  try {
    const payload: ContactBookFileV2 = {
      version: 2,
      contacts: [],
    };
    for (const [entryAccountId, map] of contactBooks) {
      for (const [, entry] of map) {
        payload.contacts.push({
          publicKeyHex: bytesToHex(entry.publicKey).toLowerCase(),
          accountId: entryAccountId,
          type: entry.type,
          flags: entry.flags,
          outPathLen: entry.outPathLen,
          outPathHex: bytesToHex(entry.outPath).toLowerCase(),
          advName: entry.advName,
          lastAdvert: entry.lastAdvert,
          advLat: entry.advLat,
          advLon: entry.advLon,
          lat: toDecimalDegrees(entry.advLat),
          lon: toDecimalDegrees(entry.advLon),
          lastMod: entry.lastMod,
          lastHeardAt: entry.lastHeardAt,
          source: entry.source,
          discoveredAt: entry.discoveredAt,
          identityBasis: entry.identityBasis,
        });
      }
    }
    for (const [, entry] of legacyContacts) {
      payload.contacts.push({
        publicKeyHex: bytesToHex(entry.publicKey).toLowerCase(),
        type: entry.type,
        flags: entry.flags,
        outPathLen: entry.outPathLen,
        outPathHex: bytesToHex(entry.outPath).toLowerCase(),
        advName: entry.advName,
        lastAdvert: entry.lastAdvert,
        advLat: entry.advLat,
        advLon: entry.advLon,
        lat: toDecimalDegrees(entry.advLat),
        lon: toDecimalDegrees(entry.advLon),
        lastMod: entry.lastMod,
        lastHeardAt: entry.lastHeardAt,
        source: entry.source,
        discoveredAt: entry.discoveredAt,
        identityBasis: entry.identityBasis,
      });
    }
    atomicWriteJson(path, payload);
  } catch {
    // best-effort persistence
  }
}

/**
 * Minimum time between two writes of the contact book file. Every write
 * rewrites the whole file, so a busy mesh must not cause one per advert. A
 * change after a quiet period is written at once; changes inside the window
 * are written together when it ends, or on disconnect
 * (flushContactBookWrites). The in-memory book is always current.
 */
export const CONTACT_BOOK_WRITE_INTERVAL_MS = 10_000;
let writeWindow: ReturnType<typeof setTimeout> | null = null;
let writePending = false;

function openWriteWindow(): void {
  writeWindow = setTimeout(() => {
    writeWindow = null;
    if (writePending) {
      writePending = false;
      writeContactsToDisk();
      openWriteWindow();
    }
  }, CONTACT_BOOK_WRITE_INTERVAL_MS);
  // A pending write must not keep a finished CLI process alive.
  writeWindow.unref?.();
}

function scheduleContactsWrite(): void {
  if (writeWindow) {
    writePending = true;
    return;
  }
  writeContactsToDisk();
  openWriteWindow();
}

/** Write pending contact-book changes now. No-op when nothing is pending. */
export function flushContactBookWrites(): void {
  if (writeWindow) {
    clearTimeout(writeWindow);
    writeWindow = null;
  }
  if (writePending) {
    writePending = false;
    writeContactsToDisk();
  }
}

let batchDepth = 0;
const batchedAccountIds = new Set<string>();
const batchedCapEvictions = new Map<string, string[]>();

/**
 * Run a synchronous group of rememberContact calls as one change: one file
 * write and one change event per account at the end, instead of one each. A
 * node sync of 350 contacts otherwise blocks the event loop for most of a
 * second.
 */
export function batchContactBookChanges(run: () => void): void {
  batchDepth += 1;
  try {
    run();
  } finally {
    batchDepth -= 1;
    if (batchDepth === 0 && batchedAccountIds.size > 0) {
      const accountIds = [...batchedAccountIds];
      batchedAccountIds.clear();
      const capEvictions = new Map(batchedCapEvictions);
      batchedCapEvictions.clear();
      scheduleContactsWrite();
      for (const accountId of accountIds) {
        emitContactBookChange(accountId, { capEvictedKeys: capEvictions.get(accountId) ?? [] });
      }
    }
  }
}

function persistContacts(accountId: string, capEvictedKeys: readonly string[] = []): void {
  if (batchDepth > 0) {
    batchedAccountIds.add(accountId);
    if (capEvictedKeys.length > 0) {
      const pending = batchedCapEvictions.get(accountId) ?? [];
      pending.push(...capEvictedKeys);
      batchedCapEvictions.set(accountId, pending);
    }
    return;
  }
  scheduleContactsWrite();
  emitContactBookChange(accountId, { capEvictedKeys });
}

export function rememberContact(
  entry: Partial<Omit<ContactBookEntry, "publicKey">> & { publicKey: Uint8Array },
  accountId: string,
  maxEntries?: number,
): void {
  ensureLoaded();
  const hex = publicKeyHexFromBytes(entry.publicKey);
  if (!hex) {
    return;
  }

  const map = getAccountMap(accountId);
  // Lazy migration: a legacy row belongs to the first account that touches it.
  let existing = map.get(hex) ?? adoptLegacyEntry(hex, accountId);

  const incomingLastAdvert = entry.lastAdvert;
  const existingLastAdvert = existing?.lastAdvert ?? 0;

  // lastAdvert is the freshness clock. An incoming advert that is older than
  // the stored one must not downgrade the freshness-dependent fields.
  const stale =
    incomingLastAdvert !== undefined &&
    existingLastAdvert !== 0 &&
    incomingLastAdvert < existingLastAdvert;

  // Liveness stamp: local gateway receive time, updated on every contact
  // interaction regardless of whether the advert payload itself is fresh.
  const nowSeconds = Math.floor(Date.now() / 1000);

  const merged: ContactBookEntry = {
    publicKey: entry.publicKey,
    type: entry.type ?? existing?.type ?? 0,
    flags: entry.flags ?? existing?.flags ?? 0,
    // No path data anywhere (fresh entry from a bare Advert push, which
    // carries only the pubkey): store unknown (-1, the firmware 0xFF
    // sentinel), never 0 — 0 decodes as "confirmed direct neighbour" and
    // would let !trace go on air with a bogus route before any contact
    // sync has confirmed a path (PR #59 review, finding 1).
    outPathLen: stale
      ? existing!.outPathLen
      : (entry.outPathLen ?? existing?.outPathLen ?? -1),
    outPath: stale
      ? existing!.outPath
      : entry.outPath
        ? normalizeOutPath(entry.outPath)
        : existing?.outPath ?? new Uint8Array(64),
    advName: cleanMeshName(entry.advName ?? "") || (existing?.advName ?? ""),
    lastAdvert: stale
      ? existing!.lastAdvert
      : (entry.lastAdvert ?? existing?.lastAdvert ?? 0),
    advLat: stale
      ? existing!.advLat
      : (entry.advLat ?? existing?.advLat ?? 0),
    advLon: stale
      ? existing!.advLon
      : (entry.advLon ?? existing?.advLon ?? 0),
    lastMod: stale
      ? existing!.lastMod
      : (entry.lastMod ?? existing?.lastMod ?? 0),
    lastHeardAt: nowSeconds,
    source: entry.source ?? existing?.source ?? "advert",
    discoveredAt: existing?.discoveredAt ?? entry.discoveredAt ?? nowSeconds,
    identityBasis:
      existing?.identityBasis === "firmware-advert-verified" ||
      entry.identityBasis === "firmware-advert-verified"
        ? "firmware-advert-verified"
        : (existing?.identityBasis ?? entry.identityBasis ?? "unknown"),
  };

  map.set(hex, merged);
  const capEvictedKeys = evictStalestAdvertContact(map, maxEntries ?? 0);
  persistContacts(accountId, capEvictedKeys);
}

export const DEFAULT_CONTACT_BOOK_EXPIRY_DAYS = 30;

/**
 * Remove contacts that were not heard for expiryDays (0 = never). Returns the
 * number of removed contacts.
 *
 * Call this only right after a successful sync of the node's own contact list:
 * the sync refreshes lastHeardAt of every contact on the node, so what expires
 * here is neither heard recently nor on the node. Contacts on the node must
 * stay, because their rows are the conflict check for shared DM key prefixes.
 *
 * The age uses lastHeardAt and discoveredAt (gateway clock), not lastAdvert,
 * which is the sender's clock and can be wrong or made up. A time in the future
 * is first set back to now, so it cannot keep a row forever. keepPublicKey is
 * the own node, which is never in its own contact list.
 *
 * Legacy rows from before per-account books (not adopted by any account yet)
 * expire with the same cutoff: they still answer DM prefix lookups.
 *
 * Expired contacts are not reported as cap evictions (ContactBookChange), so
 * their identity-binding history stays.
 */
export function expireContacts(
  accountId: string,
  expiryDays: number,
  keepPublicKey?: Uint8Array,
): number {
  if (!(expiryDays > 0)) {
    return 0;
  }
  ensureLoaded();
  const nowSeconds = Math.floor(Date.now() / 1000);
  const cutoff = nowSeconds - expiryDays * 86_400;
  const keepHex = keepPublicKey ? publicKeyHexFromBytes(keepPublicKey) : undefined;
  let changed = false;
  let removed = 0;
  const expireFrom = (map: Map<string, ContactBookEntry>) => {
    for (const [hex, entry] of map) {
      if (entry.lastHeardAt > nowSeconds) {
        entry.lastHeardAt = nowSeconds;
        changed = true;
      }
      if (entry.discoveredAt > nowSeconds) {
        entry.discoveredAt = nowSeconds;
        changed = true;
      }
      if (hex !== keepHex && Math.max(entry.lastHeardAt, entry.discoveredAt) < cutoff) {
        map.delete(hex);
        removed += 1;
        changed = true;
      }
    }
  };
  expireFrom(getAccountMap(accountId));
  expireFrom(legacyContacts);
  if (changed) {
    persistContacts(accountId);
  }
  return removed;
}

/**
 * Persist the local node's own coordinates/advert name from SelfInfo.
 * SelfInfo doesn't carry path/type/lastAdvert metadata, so those fields stay
 * at zero; the important piece is that the node's own lat/lon/name are in the
 * contact book alongside remote adverts.
 */
export function rememberSelfInfo(
  selfInfo: {
    publicKey: Uint8Array;
    name?: string;
    advLat: number;
    advLon: number;
  },
  accountId: string,
  maxEntries?: number,
): void {
  rememberContact(
    {
      publicKey: selfInfo.publicKey,
      advName: selfInfo.name,
      advLat: selfInfo.advLat,
      advLon: selfInfo.advLon,
      // The local node is by definition zero hops away: confirmed direct.
      outPathLen: 0,
      source: "contact-sync",
      discoveredAt: Math.floor(Date.now() / 1000),
      identityBasis: "unknown",
    },
    accountId,
    maxEntries,
  );
}

export function resolveContactByPrefix(
  prefixHex: string,
  accountId: string,
): ContactBookEntry | undefined {
  ensureLoaded();
  const p = prefixHex.toLowerCase();
  const map = getAccountMap(accountId);
  for (const [hex, entry] of map) {
    if (hex.startsWith(p)) {
      return entry;
    }
  }
  // A legacy row may be addressable by prefix even before it has been adopted
  // by a remember call.
  for (const [hex, entry] of legacyContacts) {
    if (hex.startsWith(p)) {
      return entry;
    }
  }
  return undefined;
}

export function resolveContactPubkeyByPrefix(
  prefixHex: string,
  accountId: string,
): Uint8Array | undefined {
  return resolveContactByPrefix(prefixHex, accountId)?.publicKey;
}

/**
 * Returns the 12-character hex prefix (first 6 bytes of the pubkey) used as
 * the DM sender identifier.
 */
export function formatContactPrefix(entry: ContactBookEntry): string {
  return bytesToHex(entry.publicKey.slice(0, MESHCORE_PUBKEY_PREFIX_LENGTH)).toLowerCase();
}

/**
 * Return all entries for a specific account, or all entries across every
 * account (and any not-yet-adopted legacy rows) when no accountId is given.
 * The no-argument form is intended for tests/debugging only.
 */
export function getContactBookEntries(accountId?: string): ContactBookEntry[] {
  ensureLoaded();
  if (accountId) {
    return Array.from(getAccountMap(accountId).values());
  }
  const all: ContactBookEntry[] = Array.from(legacyContacts.values());
  for (const map of contactBooks.values()) {
    all.push(...map.values());
  }
  return all;
}

/** Retrieve a stored contact by full 32-byte public key, or undefined if unknown. */
export function getContactByPubkey(
  publicKey: Uint8Array,
  accountId: string,
): ContactBookEntry | undefined {
  ensureLoaded();
  const hex = publicKeyHexFromBytes(publicKey);
  if (!hex) {
    return undefined;
  }
  return getAccountMap(accountId).get(hex) ?? adoptLegacyEntry(hex, accountId);
}

/**
 * True when a contact entry has no advert metadata yet. This happens when the
 * entry was created from an Advert push (0x80) for a known contact, which only
 * carries the pubkey; the full metadata must then be fetched from the node.
 */
export function contactHasMissingMetadata(entry: ContactBookEntry): boolean {
  return entry.advName === "" && entry.lastAdvert === 0;
}

/**
 * Re-sync a known contact's position/metadata from the node when a 0x80 push
 * arrives and the stored `lastAdvert` timestamp is older than this. The
 * firmware advertises its own `lastAdvert` in seconds since epoch; the stored
 * value is compared against the current gateway time.
 */
export const POSITION_RESYNC_AFTER_MS = 6 * 60 * 60 * 1000;

/** @internal Reset function for tests only. Does not delete the persisted file. */
export function resetContactBookForTests(): void {
  contactBooks.clear();
  legacyContacts.clear();
  cacheLoaded = false;
  changeListeners.length = 0;
  if (writeWindow) {
    clearTimeout(writeWindow);
    writeWindow = null;
  }
  writePending = false;
  batchDepth = 0;
  batchedAccountIds.clear();
  batchedCapEvictions.clear();
}

/**
 * When a station last advertised, in epoch seconds, for "heard recently"
 * counts and ages. 0 = unknown.
 *
 * lastHeardAt is NOT a heard signal: every contact sync re-stamps it for every
 * contact on the node (it is the expiry clock). lastAdvert is the station's
 * own advert time, so a station with an unset or wrong clock is left out
 * (undercount, never overcount). A time up to 5 minutes ahead is taken as
 * now; further ahead is treated as unknown.
 */
export const ADVERT_FUTURE_SLACK_S = 300;

export function advertAge(entry: { lastAdvert: number }, nowSeconds: number): number {
  const t = entry.lastAdvert;
  if (!Number.isFinite(t) || t <= 0 || t > nowSeconds + ADVERT_FUTURE_SLACK_S) return 0;
  return Math.min(t, nowSeconds);
}
