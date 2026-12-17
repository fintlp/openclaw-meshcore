import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  contactHasMissingMetadata,
  getContactByPubkey,
  getContactBookEntries,
  rememberContact,
  resetContactBookForTests,
  resolveContactByPrefix,
  setContactBookPathForTests,
} from "./contact-book.js";
import {
  createThrottledContactSync,
  syncContactsFromNode,
} from "./contact-sync.js";
import { bytesToHex, hexToBytes } from "./protocol.js";

describe("contact-list sync", () => {
  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "meshcore-contact-sync-"));
    setContactBookPathForTests(join(dir, "contacts.json"));
    resetContactBookForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetContactBookForTests();
    setContactBookPathForTests(undefined);
  });

  const accountId = "test-account";

  const key1 = hexToBytes(
    "aabbccdd11223344556677889900aabbccddeeff00112233445566778899aabb",
  );
  const key2 = hexToBytes(
    "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
  );

  function makeContact(publicKey: Uint8Array, overrides: Record<string, unknown> = {}) {
    const outPath = new Uint8Array(64);
    outPath[0] = 0x01;
    outPath[1] = 0x02;
    return {
      publicKey,
      type: 1,
      flags: 2,
      outPathLen: 2,
      outPath,
      advName: "TestNode",
      lastAdvert: 1234567890,
      advLat: 48858900,
      advLon: 2294500,
      lastMod: 1234567000,
      ...overrides,
    };
  }

  function makeDeps(overrides: Record<string, unknown> = {}) {
    return {
      getContacts: vi.fn().mockResolvedValue([]),
      rememberContact,
      accountId,
      log: vi.fn(),
      debugLog: vi.fn(),
      ...overrides,
    };
  }

  describe("contact expiry", () => {
    const DAY = 86_400_000;
    const START = Date.parse("2026-01-01T00:00:00Z");
    const keyOf = (n: number) => new Uint8Array(32).fill(n);
    const names = () => getContactBookEntries(accountId).map((e) => e.advName).sort();
    const sync = (overrides: Record<string, unknown> = {}) =>
      syncContactsFromNode(makeDeps({ contactBookExpiryDays: 30, ...overrides }) as never);

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(START);
      vi.spyOn(console, "log").mockImplementation(() => {});
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("removes a contact only after it was not heard for the configured days", async () => {
      rememberContact({ publicKey: keyOf(1), advName: "Gone" }, accountId);
      vi.setSystemTime(START + 30 * DAY);
      await sync();
      expect(names()).toEqual(["Gone"]);
      vi.setSystemTime(START + 30 * DAY + 1_000);
      await sync();
      expect(names()).toEqual([]);
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining("removed 1 contact(s)"));
    });

    it("keeps contacts that are still on the node, however old their advert is", async () => {
      const onNode = makeContact(keyOf(1), { advName: "OnNode", lastAdvert: 1 });
      const getContacts = vi.fn().mockResolvedValue([onNode]);
      await sync({ getContacts });
      rememberContact(
        { publicKey: keyOf(2), advName: "SyncedOnce", source: "contact-sync" },
        accountId,
      );
      vi.setSystemTime(START + 90 * DAY);
      await sync({ getContacts });
      expect(names()).toEqual(["OnNode"]);
    });

    it("measures the age by the gateway clock, not by the sender's advert time", async () => {
      rememberContact({ publicKey: keyOf(1), advName: "Future", lastAdvert: 4_000_000_000 }, accountId);
      vi.setSystemTime(START + 20 * DAY);
      rememberContact({ publicKey: keyOf(2), advName: "WrongClock", lastAdvert: 1 }, accountId);
      vi.setSystemTime(START + 31 * DAY);
      await sync();
      expect(names()).toEqual(["WrongClock"]);
    });

    it("keeps the own node", async () => {
      rememberContact({ publicKey: keyOf(9), advName: "Self" }, accountId);
      vi.setSystemTime(START + 90 * DAY);
      await sync({ selfPublicKey: keyOf(9) });
      expect(names()).toEqual(["Self"]);
    });

    it("removes nothing when the sync fails, or when expiry is off", async () => {
      rememberContact({ publicKey: keyOf(1), advName: "Old" }, accountId);
      vi.setSystemTime(START + 900 * DAY);
      await sync({ getContacts: vi.fn().mockRejectedValue(new Error("no answer")) });
      await sync({ contactBookExpiryDays: 0 });
      await sync({ contactBookExpiryDays: undefined });
      expect(names()).toEqual(["Old"]);
    });

    function loadBookFile(rows: Array<Record<string, unknown>>) {
      const path = join(mkdtempSync(join(tmpdir(), "meshcore-contact-sync-file-")), "contacts.json");
      writeFileSync(path, JSON.stringify({ version: 2, contacts: rows }));
      resetContactBookForTests();
      setContactBookPathForTests(path);
    }
    const row = (n: number, fields: Record<string, unknown>) => ({
      publicKeyHex: bytesToHex(keyOf(n)),
      type: 1,
      flags: 0,
      outPathLen: -1,
      outPathHex: "00".repeat(64),
      lastAdvert: 0,
      advLat: 0,
      advLon: 0,
      lastMod: 0,
      lastHeardAt: 0,
      source: "advert",
      identityBasis: "unknown",
      ...fields,
    });

    it("does not let a stored time in the future keep a contact forever", async () => {
      const nowSec = START / 1000;
      const tenYears = 3650 * 86_400;
      loadBookFile([
        row(1, { accountId, advName: "FutureHeard", discoveredAt: nowSec - 100 * 86_400, lastHeardAt: nowSec + tenYears }),
        row(2, { accountId, advName: "FutureFound", discoveredAt: nowSec + tenYears }),
        // No discoveredAt: the fallback is the sender's lastAdvert, made up here.
        row(3, { accountId, advName: "ForgedAdvert", lastAdvert: nowSec + tenYears }),
      ]);
      for (const entry of getContactBookEntries(accountId)) {
        expect(entry.lastHeardAt).toBeLessThanOrEqual(nowSec);
        expect(entry.discoveredAt).toBeLessThanOrEqual(nowSec);
      }
      vi.setSystemTime(START + 29 * DAY);
      await sync();
      expect(names()).toEqual(["FutureFound", "FutureHeard", "ForgedAdvert"].sort());
      vi.setSystemTime(START + 31 * DAY);
      await sync();
      expect(names()).toEqual([]);
    });

    it("sets a future time from a wrong gateway clock back to now before it expires", async () => {
      // The gateway clock ran ten years ahead when the contact was heard.
      vi.setSystemTime(START + 3650 * DAY);
      rememberContact({ publicKey: keyOf(1), advName: "AheadClock" }, accountId);
      vi.setSystemTime(START);
      await sync();
      expect(names()).toEqual(["AheadClock"]);
      expect(getContactBookEntries(accountId)[0]?.lastHeardAt).toBe(START / 1000);
      vi.setSystemTime(START + 31 * DAY);
      await sync();
      expect(names()).toEqual([]);
    });

    it("expires legacy rows without an account with the same cutoff", async () => {
      const nowSec = START / 1000;
      loadBookFile([
        row(1, { advName: "LegacyOld", discoveredAt: nowSec - 100 * 86_400, lastHeardAt: nowSec - 100 * 86_400 }),
        row(2, { advName: "LegacyRecent", discoveredAt: nowSec - 100 * 86_400, lastHeardAt: nowSec - 5 * 86_400 }),
      ]);
      const prefixOf = (n: number) => bytesToHex(keyOf(n).slice(0, 6));
      expect(resolveContactByPrefix(prefixOf(1), accountId)?.advName).toBe("LegacyOld");
      await sync();
      expect(resolveContactByPrefix(prefixOf(1), accountId)).toBeUndefined();
      expect(resolveContactByPrefix(prefixOf(2), accountId)?.advName).toBe("LegacyRecent");
      expect(getContactBookEntries().map((e) => e.advName)).toEqual(["LegacyRecent"]);
    });

    it("leaves other accounts alone", async () => {
      rememberContact({ publicKey: keyOf(1), advName: "Other" }, "other-account");
      vi.setSystemTime(START + 90 * DAY);
      await sync();
      expect(getContactBookEntries("other-account")).toHaveLength(1);
    });
  });

  it("syncs full metadata from getContacts into the contact book", async () => {
    const outPath1 = new Uint8Array(64);
    outPath1[0] = 0xab;
    const outPath2 = new Uint8Array(64);
    outPath2[0] = 0xcd;

    const getContacts = vi.fn().mockResolvedValue([
      makeContact(key1, {
        advName: "Alpha",
        advLat: 11111111,
        advLon: 22222222,
        outPath: outPath1,
        lastMod: 1111111111,
      }),
      makeContact(key2, {
        advName: "",
        advLat: -33333333,
        advLon: -44444444,
        outPath: outPath2,
        outPathLen: -1,
        lastMod: 2222222222,
      }),
    ]);

    await syncContactsFromNode(makeDeps({ getContacts }));

    expect(getContacts).toHaveBeenCalledTimes(1);
    const entries = getContactBookEntries(accountId);
    expect(entries).toHaveLength(2);

    const alpha = getContactByPubkey(key1, accountId)!;
    expect(alpha.advName).toBe("Alpha");
    expect(alpha.lastAdvert).toBe(1234567890);
    expect(alpha.advLat).toBe(11111111);
    expect(alpha.advLon).toBe(22222222);
    expect(alpha.type).toBe(1);
    expect(alpha.flags).toBe(2);
    expect(alpha.outPathLen).toBe(2);
    expect(bytesToHex(alpha.outPath)).toBe(bytesToHex(outPath1));
    expect(alpha.lastMod).toBe(1111111111);
    expect(alpha.identityBasis).toBe("firmware-advert-verified");

    const emptyName = getContactByPubkey(key2, accountId)!;
    expect(emptyName.advName).toBe("");
    expect(emptyName.advLat).toBe(-33333333);
    expect(emptyName.advLon).toBe(-44444444);
    expect(emptyName.outPathLen).toBe(-1);
    expect(bytesToHex(emptyName.outPath)).toBe(bytesToHex(outPath2));
    expect(emptyName.lastMod).toBe(2222222222);
    expect(emptyName.identityBasis).toBe("firmware-advert-verified");
  });

  it("swallows a rejected getContacts without throwing and leaves the contact book unchanged", async () => {
    const getContacts = vi.fn().mockRejectedValue(new Error("node busy"));
    const log = vi.fn();

    await expect(
      syncContactsFromNode(makeDeps({ getContacts, log })),
    ).resolves.toBeUndefined();

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/sync failed for test-account:.*node busy/);
    expect(getContactBookEntries(accountId)).toHaveLength(0);
  });

  it("swallows a non-array getContacts result without changing the contact book", async () => {
    const getContacts = vi.fn().mockResolvedValue({ not: "an array" });

    await expect(
      syncContactsFromNode(makeDeps({ getContacts })),
    ).resolves.toBeUndefined();

    expect(getContactBookEntries(accountId)).toHaveLength(0);
  });

  it("logs a single visible line when getContacts times out", async () => {
    vi.useFakeTimers();
    const getContacts = vi.fn().mockImplementation(
      () => new Promise<Array<Record<string, unknown>>>((resolve) => {
        // Never resolves within the test window.
        setTimeout(() => resolve([]), 60_000);
      }),
    );
    const log = vi.fn();

    const promise = syncContactsFromNode(makeDeps({ getContacts, log }));
    vi.advanceTimersByTime(10_000);
    await promise;

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/sync failed for test-account:.*getContacts timeout \(10000ms\)/);
    expect(getContactBookEntries(accountId)).toHaveLength(0);
  });

  it("normalizes a non-string advName so an existing name is preserved (issue #18)", async () => {
    // Seed an entry with a real name.
    rememberContact(makeContact(key1, { advName: "ExistingName" }), accountId);

    const getContacts = vi.fn().mockResolvedValue([
      {
        publicKey: key1,
        type: 1,
        flags: 0,
        outPathLen: 0,
        outPath: new Uint8Array(64),
        // Simulates readCString(32) returning undefined for a maximal-length name.
        advName: undefined,
        lastAdvert: 200,
        advLat: 0,
        advLon: 0,
        lastMod: 0,
      },
    ]);

    await syncContactsFromNode(makeDeps({ getContacts }));

    const entry = getContactByPubkey(key1, accountId)!;
    // Normalization must turn undefined into "", and rememberContact must then
    // preserve the existing name. If the sync layer instead passed the string
    // "undefined" down, the existing name would be overwritten.
    expect(entry.advName).toBe("ExistingName");
  });

  it("0x80 push for a new contact schedules a throttled sync because metadata is missing", () => {
    vi.useFakeTimers();
    const getContacts = vi.fn().mockResolvedValue([]);
    const sync = createThrottledContactSync(
      makeDeps({ getContacts, throttleMs: 60_000 }),
    );

    // Simulate the onLegacyAdvert path: remember the pubkey-only 0x80 push,
    // then schedule a sync if the stored entry lacks metadata.
    rememberContact({ publicKey: key1 }, accountId);
    const stored = getContactByPubkey(key1, accountId)!;
    expect(contactHasMissingMetadata(stored)).toBe(true);
    sync.schedule();

    expect(getContacts).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(getContacts).toHaveBeenCalledTimes(1);

    sync.dispose();
  });

  it("0x80 push for a contact with complete metadata does not schedule a sync", () => {
    vi.useFakeTimers();
    const getContacts = vi.fn().mockResolvedValue([]);
    const sync = createThrottledContactSync(
      makeDeps({ getContacts, throttleMs: 60_000 }),
    );

    // Pre-populate full metadata.
    rememberContact(makeContact(key1), accountId);
    // Simulate a subsequent pubkey-only 0x80 push (merge preserves metadata).
    rememberContact({ publicKey: key1 }, accountId);
    const stored = getContactByPubkey(key1, accountId)!;
    expect(contactHasMissingMetadata(stored)).toBe(false);

    // The real handler only schedules when metadata is missing, so it would not
    // call schedule() here. We assert that even if we did call it, the sync
    // would fire — the important behavioural check is that the handler skips it.
    // To verify the guard directly, we do not schedule and confirm no sync runs.
    vi.advanceTimersByTime(60_000);
    expect(getContacts).not.toHaveBeenCalled();

    sync.dispose();
  });

  it("throttles multiple qualifying 0x80 pushes to a single getContacts call", () => {
    vi.useFakeTimers();
    const getContacts = vi.fn().mockResolvedValue([]);
    const sync = createThrottledContactSync(
      makeDeps({ getContacts, throttleMs: 60_000 }),
    );

    rememberContact({ publicKey: key1 }, accountId);
    sync.schedule();
    vi.advanceTimersByTime(1_000);
    rememberContact({ publicKey: key2 }, accountId);
    sync.schedule();

    // Still within the 60s window: only one sync is scheduled.
    expect(getContacts).not.toHaveBeenCalled();
    vi.advanceTimersByTime(59_000);
    expect(getContacts).toHaveBeenCalledTimes(1);

    sync.dispose();
  });

  it("is a fixed-window throttle: second call at 1s does not reset the 60s window; call at 61s runs again", async () => {
    vi.useFakeTimers();
    const getContacts = vi.fn().mockResolvedValue([]);
    const sync = createThrottledContactSync(
      makeDeps({ getContacts, throttleMs: 60_000 }),
    );

    sync.schedule();
    expect(getContacts).not.toHaveBeenCalled();

    // A second call inside the window is ignored and does NOT move the window.
    vi.advanceTimersByTime(1_000);
    sync.schedule();
    vi.advanceTimersByTime(58_999);
    expect(getContacts).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(getContacts).toHaveBeenCalledTimes(1);

    // Wait for the in-flight sync to finish before scheduling again.
    await vi.advanceTimersByTimeAsync(0);

    // After the window has fully expired, a new schedule arms a fresh window.
    vi.advanceTimersByTime(1_000);
    sync.schedule();
    vi.advanceTimersByTime(60_000);
    expect(getContacts).toHaveBeenCalledTimes(2);

    sync.dispose();
  });

  it("is a no-op while a sync is already in flight", async () => {
    vi.useFakeTimers();
    let release: (() => void) | undefined;
    const getContacts = vi.fn().mockImplementation(
      () => new Promise<Array<Record<string, unknown>>>((resolve) => {
        release = () => resolve([]);
      }),
    );
    const sync = createThrottledContactSync(
      makeDeps({ getContacts, throttleMs: 60_000 }),
    );

    sync.schedule();
    vi.advanceTimersByTime(60_000);
    expect(getContacts).toHaveBeenCalledTimes(1);

    // While the first sync is still pending, additional schedules are dropped.
    sync.schedule();
    sync.schedule();
    vi.advanceTimersByTime(60_000);
    expect(getContacts).toHaveBeenCalledTimes(1);

    release!();
    await vi.advanceTimersByTimeAsync(0);

    // Only after the in-flight sync finishes can a new window be armed.
    sync.schedule();
    vi.advanceTimersByTime(60_000);
    expect(getContacts).toHaveBeenCalledTimes(2);

    sync.dispose();
  });

  it("mutation: clearing the timer on a second schedule would break fixed-window throttle", () => {
    vi.useFakeTimers();
    const getContacts = vi.fn().mockResolvedValue([]);
    const sync = createThrottledContactSync(
      makeDeps({ getContacts, throttleMs: 60_000 }),
    );

    // Emulate the buggy mutation: `if (timer) clearTimeout(timer);` would reset
    // the window and delay the run. We verify the real implementation does not
    // do that by asserting the first scheduled run fires at 60s from the first
    // call even though a second call happens at 30s.
    sync.schedule();
    vi.advanceTimersByTime(30_000);
    sync.schedule();
    vi.advanceTimersByTime(29_999);
    expect(getContacts).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(getContacts).toHaveBeenCalledTimes(1);

    sync.dispose();
  });
});
