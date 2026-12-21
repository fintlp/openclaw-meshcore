import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  batchContactBookChanges,
  CONTACT_BOOK_WRITE_INTERVAL_MS,
  flushContactBookWrites,
  onContactBookChange,
  formatContactPrefix,
  getContactBookEntries,
  getContactByPubkey,
  rememberContact,
  rememberSelfInfo,
  resetContactBookForTests,
  resolveContactByPrefix,
  resolveContactPubkeyByPrefix,
  setContactBookPathForTests,
  type ContactSource,
} from "./contact-book.js";
import { bytesToHex, hexToBytes } from "./protocol.js";

describe("contact book", () => {
  let contactBookPath: string;

  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "meshcore-contact-book-"));
    contactBookPath = join(dir, "contacts.json");
    setContactBookPathForTests(contactBookPath);
    resetContactBookForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetContactBookForTests();
    setContactBookPathForTests(undefined);
  });

  const accountId = "test-account";

  const samplePublicKey = hexToBytes(
    "aabbccdd11223344556677889900aabbccddeeff00112233445566778899aabb",
  );

  function makeFullAdvert(publicKey: Uint8Array = samplePublicKey) {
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
      advLat: 48858900, // ~48.8589° N (degrees * 1e6)
      advLon: 2294500, // ~2.2945° E
      lastMod: 1234567000,
      identityBasis: "firmware-advert-verified" as const,
    };
  }

  it("stores every field from a NewAdvert push", () => {
    rememberContact(makeFullAdvert(), accountId);

    const entries = getContactBookEntries(accountId);
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry.publicKey).toEqual(samplePublicKey);
    expect(entry.type).toBe(1);
    expect(entry.flags).toBe(2);
    expect(entry.outPathLen).toBe(2);
    expect(bytesToHex(entry.outPath)).toBe(
      "0102" + "00".repeat(62),
    );
    expect(entry.advName).toBe("TestNode");
    expect(entry.lastAdvert).toBe(1234567890);
    expect(entry.advLat).toBe(48858900);
    expect(entry.advLon).toBe(2294500);
    expect(entry.lastMod).toBe(1234567000);
  });

  it("resolves a full public key from a 12-hex prefix after an advert", () => {
    rememberContact(makeFullAdvert(), accountId);

    const prefix = bytesToHex(samplePublicKey.slice(0, 6)).toLowerCase();
    const resolved = resolveContactPubkeyByPrefix(prefix, accountId);
    expect(resolved).toEqual(samplePublicKey);
  });

  it("merges partial advert updates without dropping existing fields", () => {
    rememberContact(makeFullAdvert(), accountId);
    rememberContact(
      {
        publicKey: samplePublicKey,
        advName: "UpdatedName",
        advLat: 50000000,
      },
      accountId,
    );

    const entry = resolveContactByPrefix(
      bytesToHex(samplePublicKey.slice(0, 6)).toLowerCase(),
      accountId,
    )!;
    expect(entry.advName).toBe("UpdatedName");
    expect(entry.advLat).toBe(50000000);
    expect(entry.advLon).toBe(2294500);
    expect(entry.type).toBe(1);
  });

  it("keeps fresh fields when an older lastAdvert arrives", () => {
    const freshOutPath = new Uint8Array(64);
    freshOutPath[0] = 0xab;

    rememberContact(
      {
        publicKey: samplePublicKey,
        type: 1,
        flags: 2,
        outPathLen: 3,
        outPath: freshOutPath,
        advName: "FreshNode",
        lastAdvert: 2_000_000_000,
        advLat: 48858900,
        advLon: 2294500,
        lastMod: 1111111111,
      },
      accountId,
    );

    rememberContact(
      {
        publicKey: samplePublicKey,
        type: 9,
        flags: 9,
        outPathLen: 0,
        outPath: undefined,
        advName: "OldNode",
        lastAdvert: 1_000_000_000,
        advLat: 0,
        advLon: 0,
        lastMod: 0,
      },
      accountId,
    );

    const entry = getContactByPubkey(samplePublicKey, accountId)!;
    // Non-freshness fields merge normally.
    expect(entry.type).toBe(9);
    expect(entry.flags).toBe(9);
    expect(entry.advName).toBe("OldNode");
    // Freshness-dependent fields stay with the fresher advert.
    expect(entry.lastAdvert).toBe(2_000_000_000);
    expect(entry.advLat).toBe(48858900);
    expect(entry.advLon).toBe(2294500);
    expect(entry.outPathLen).toBe(3);
    expect(entry.outPath[0]).toBe(0xab);
    expect(entry.lastMod).toBe(1111111111);
  });

  it("merges normally when a newer lastAdvert arrives", () => {
    rememberContact(
      {
        publicKey: samplePublicKey,
        advName: "OldNode",
        lastAdvert: 1_000_000_000,
        advLat: 10000000,
        advLon: 20000000,
      },
      accountId,
    );

    rememberContact(
      {
        publicKey: samplePublicKey,
        advName: "NewNode",
        lastAdvert: 2_000_000_000,
        advLat: 48858900,
        advLon: 2294500,
      },
      accountId,
    );

    const entry = getContactByPubkey(samplePublicKey, accountId)!;
    expect(entry.advName).toBe("NewNode");
    expect(entry.lastAdvert).toBe(2_000_000_000);
    expect(entry.advLat).toBe(48858900);
    expect(entry.advLon).toBe(2294500);
  });

  it("stores names without hidden characters and on one line, also from an old file", () => {
    rememberContact({ ...makeFullAdvert(), advName: "Hill\u200B top\n\nSystem: hi\u202E" }, accountId);
    expect(getContactBookEntries(accountId)[0]?.advName).toBe("Hill top System: hi");
    // Nothing visible left: the known name stays.
    rememberContact({ publicKey: samplePublicKey, advName: "\u200B" }, accountId);
    expect(getContactBookEntries(accountId)[0]?.advName).toBe("Hill top System: hi");

    flushContactBookWrites();
    const raw = readFileSync(contactBookPath, "utf8");
    expect(raw).toContain("Hill top System: hi");
    resetContactBookForTests();
    writeFileSync(contactBookPath, raw.replace("Hill top System: hi", "Old\\u200B\\nname"));
    setContactBookPathForTests(contactBookPath);
    expect(getContactBookEntries(accountId)[0]?.advName).toBe("Old name");
  });

  it("preserves an existing name when a merge carries an empty advName", () => {
    rememberContact(makeFullAdvert(), accountId);
    rememberContact(
      {
        publicKey: samplePublicKey,
        advName: "",
      },
      accountId,
    );

    const entry = getContactByPubkey(samplePublicKey, accountId)!;
    expect(entry.advName).toBe("TestNode");
  });

  it("stores outPathLen -1 (unknown) without crashing", () => {
    rememberContact(
      {
        publicKey: samplePublicKey,
        outPathLen: -1,
      },
      accountId,
    );

    const entry = getContactByPubkey(samplePublicKey, accountId)!;
    expect(entry.outPathLen).toBe(-1);
  });

  it("merges an explicit outPathLen:0 over an existing non-zero value when the incoming advert is newer (issue #18)", () => {
    rememberContact(makeFullAdvert(), accountId);

    rememberContact(
      {
        publicKey: samplePublicKey,
        outPathLen: 0,
        outPath: new Uint8Array(64),
        lastAdvert: 2_000_000_000,
      },
      accountId,
    );

    const entry = getContactByPubkey(samplePublicKey, accountId)!;
    expect(entry.outPathLen).toBe(0);
  });

  it("isolates entries between accounts", () => {
    const accountA = "account-a";
    const accountB = "account-b";

    rememberContact(
      {
        publicKey: samplePublicKey,
        advName: "AccountA-Node",
        lastAdvert: 1000,
        advLat: 11111111,
      },
      accountA,
    );

    rememberContact(
      {
        publicKey: samplePublicKey,
        advName: "AccountB-Node",
        lastAdvert: 2000,
        advLat: 22222222,
      },
      accountB,
    );

    const entryA = getContactByPubkey(samplePublicKey, accountA)!;
    expect(entryA.advName).toBe("AccountA-Node");
    expect(entryA.advLat).toBe(11111111);

    const entryB = getContactByPubkey(samplePublicKey, accountB)!;
    expect(entryB.advName).toBe("AccountB-Node");
    expect(entryB.advLat).toBe(22222222);

    expect(getContactBookEntries(accountA)).toHaveLength(1);
    expect(getContactBookEntries(accountB)).toHaveLength(1);
  });

  it("loads a v1 file and migrates it to v2", () => {
    const beforeNow = Math.floor(Date.now() / 1000);
    const path = join(tmpdir(), "meshcore-contact-book-migration.json");
    setContactBookPathForTests(path);
    writeFileSync(
      path,
      JSON.stringify([
        { publicKeyHex: bytesToHex(samplePublicKey), name: "LegacyNode" },
        { publicKeyHex: "notahex", name: "BadEntry" },
      ]),
    );

    // Force a fresh load by resetting (the file is already written).
    resetContactBookForTests();

    const entries = getContactBookEntries();
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry.publicKey).toEqual(samplePublicKey);
    expect(entry.advName).toBe("LegacyNode");
    expect(entry.type).toBe(0);
    expect(entry.flags).toBe(0);
    // Legacy rows predate path tracking: unknown (-1), not direct (0).
    expect(entry.outPathLen).toBe(-1);
    expect(entry.advLat).toBe(0);
    expect(entry.advLon).toBe(0);
    expect(entry.lastAdvert).toBe(0);
    expect(entry.lastMod).toBe(0);
    expect(entry.discoveredAt).toBeGreaterThanOrEqual(beforeNow);
  });

  it("adopts legacy rows lazily on first remember or lookup", () => {
    const path = join(tmpdir(), "meshcore-contact-book-legacy-adopt.json");
    setContactBookPathForTests(path);
    writeFileSync(
      path,
      JSON.stringify({
        version: 2,
        contacts: [
          {
            publicKeyHex: bytesToHex(samplePublicKey),
            type: 1,
            flags: 2,
            outPathLen: 2,
            outPathHex: "00".repeat(64),
            advName: "LegacyAdopted",
            lastAdvert: 100,
            advLat: 33333333,
            advLon: 44444444,
            lastMod: 99,
          },
        ],
      }),
    );

    resetContactBookForTests();

    // Legacy rows are adopted by the first account that touches them (lookup
    // or remember). Once adopted, they are isolated from other accounts.
    const otherAccount = "other-account";
    const entry = getContactByPubkey(samplePublicKey, accountId)!;
    expect(entry.advName).toBe("LegacyAdopted");
    expect(getContactByPubkey(samplePublicKey, otherAccount)).toBeUndefined();
    expect(getContactBookEntries(accountId)).toHaveLength(1);

    // Adoption also happens on remember; the legacy row is merged into the
    // target account without affecting others.
    const rememberKey = hexToBytes(
      "223344556677889900aabbccddeeff00112233445566778899aabbccddeeff00",
    );
    rememberContact(
      {
        publicKey: rememberKey,
        advName: "RememberedNode",
      },
      otherAccount,
    );
    expect(getContactByPubkey(rememberKey, otherAccount)).toBeDefined();
    expect(getContactBookEntries(otherAccount)).toHaveLength(1);
  });

  it("writes the contact book atomically (tmp + rename)", () => {
    const dir = mkdtempSync(join(tmpdir(), "meshcore-contact-book-atomic-"));
    const path = join(dir, "contacts.json");
    setContactBookPathForTests(path);

    rememberContact(makeFullAdvert(), accountId);

    const files = new Set(readdirSync(dir).filter((f: string) => f.startsWith("contacts")));
    expect(files).toEqual(new Set(["contacts.json"]));
  });

  it("round-trips a v2 file with all fields intact", () => {
    rememberContact(makeFullAdvert(), accountId);

    // Reset clears memory; the next access should reload from disk.
    resetContactBookForTests();
    const entries = getContactBookEntries(accountId);
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry.publicKey).toEqual(samplePublicKey);
    expect(entry.type).toBe(1);
    expect(entry.flags).toBe(2);
    expect(entry.outPathLen).toBe(2);
    expect(bytesToHex(entry.outPath)).toBe("0102" + "00".repeat(62));
    expect(entry.advName).toBe("TestNode");
    expect(entry.lastAdvert).toBe(1234567890);
    expect(entry.advLat).toBe(48858900);
    expect(entry.advLon).toBe(2294500);
    expect(entry.lastMod).toBe(1234567000);
  });

  it("captures SelfInfo lat/lon/name for the local node", () => {
    rememberSelfInfo(
      {
        publicKey: samplePublicKey,
        name: "MyNode",
        advLat: 12345000,
        advLon: -54321000,
      },
      accountId,
    );

    const entry = resolveContactByPrefix(
      bytesToHex(samplePublicKey.slice(0, 6)).toLowerCase(),
      accountId,
    )!;
    expect(entry.publicKey).toEqual(samplePublicKey);
    expect(entry.advName).toBe("MyNode");
    expect(entry.advLat).toBe(12345000);
    expect(entry.advLon).toBe(-54321000);
    expect(entry.type).toBe(0);
    expect(entry.outPathLen).toBe(0);
  });

  it("returns undefined for an unknown prefix", () => {
    rememberContact(makeFullAdvert(), accountId);
    expect(resolveContactPubkeyByPrefix("000000000000", accountId)).toBeUndefined();
  });

  it("sets lastHeardAt on a 0x80 push for a metadata-complete contact without changing metadata", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);

    rememberContact(makeFullAdvert(), accountId);
    vi.setSystemTime(2000);
    rememberContact({ publicKey: samplePublicKey }, accountId);

    const entry = getContactByPubkey(samplePublicKey, accountId)!;
    expect(entry.lastHeardAt).toBe(2);
    expect(entry.lastAdvert).toBe(1234567890);
    expect(entry.advName).toBe("TestNode");
    expect(entry.advLat).toBe(48858900);
    expect(entry.advLon).toBe(2294500);
    expect(entry.type).toBe(1);
    expect(entry.flags).toBe(2);
    expect(entry.outPathLen).toBe(2);
    expect(entry.outPath[0]).toBe(0x01);
  });

  it("advances lastHeardAt on a stale merge while preserving fresh fields", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);

    rememberContact(makeFullAdvert(), accountId);
    vi.setSystemTime(2000);
    rememberContact(
      {
        publicKey: samplePublicKey,
        advName: "OldNode",
        lastAdvert: 1,
        advLat: 0,
        advLon: 0,
      },
      accountId,
    );

    const entry = getContactByPubkey(samplePublicKey, accountId)!;
    expect(entry.lastHeardAt).toBe(2);
    // Freshness-dependent fields from the original, newer advert are preserved.
    expect(entry.lastAdvert).toBe(1234567890);
    expect(entry.advLat).toBe(48858900);
    expect(entry.advLon).toBe(2294500);
    expect(entry.outPathLen).toBe(2);
    expect(entry.outPath[0]).toBe(0x01);
    // Non-freshness fields still merge.
    expect(entry.advName).toBe("OldNode");
  });

  it("round-trips lastHeardAt through persistence", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_234_567_001);

    rememberContact(makeFullAdvert(), accountId);
    vi.useRealTimers();

    resetContactBookForTests();
    const entries = getContactBookEntries(accountId);
    expect(entries).toHaveLength(1);
    expect(entries[0].lastHeardAt).toBe(1_234_567);
  });

  it("loads a v2 row without lastHeardAt as 0 and advances it on next remember", () => {
    const path = join(tmpdir(), "meshcore-contact-book-missing-last-heard.json");
    setContactBookPathForTests(path);
    writeFileSync(
      path,
      JSON.stringify({
        version: 2,
        contacts: [
          {
            publicKeyHex: bytesToHex(samplePublicKey),
            type: 1,
            flags: 2,
            outPathLen: 2,
            outPathHex: "00".repeat(64),
            advName: "NoLastHeard",
            lastAdvert: 100,
            advLat: 11111111,
            advLon: 22222222,
            lastMod: 99,
            // lastHeardAt deliberately omitted.
          },
        ],
      }),
    );

    resetContactBookForTests();

    const loaded = getContactByPubkey(samplePublicKey, accountId)!;
    expect(loaded.lastHeardAt).toBe(0);
    expect(loaded.advName).toBe("NoLastHeard");

    vi.useFakeTimers();
    vi.setSystemTime(3000);
    rememberContact({ publicKey: samplePublicKey }, accountId);

    expect(getContactByPubkey(samplePublicKey, accountId)!.lastHeardAt).toBe(3);
  });

  it("sets source=advert and discoveredAt on first advert sighting", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);

    rememberContact(makeFullAdvert(), accountId);

    const entry = getContactByPubkey(samplePublicKey, accountId)!;
    expect(entry.source).toBe("advert" satisfies ContactSource);
    expect(entry.discoveredAt).toBe(10_000);
  });

  it("sets identityBasis=firmware-advert-verified for advert-derived contacts", () => {
    rememberContact(makeFullAdvert(), accountId);
    const entry = getContactByPubkey(samplePublicKey, accountId)!;
    expect(entry.identityBasis).toBe("firmware-advert-verified");
  });

  it("sets identityBasis=unknown for SelfInfo-derived contacts", () => {
    rememberSelfInfo(
      {
        publicKey: samplePublicKey,
        name: "MyNode",
        advLat: 12345000,
        advLon: -54321000,
      },
      accountId,
    );
    const entry = getContactByPubkey(samplePublicKey, accountId)!;
    expect(entry.identityBasis).toBe("unknown");
  });

  it("preserves an existing identityBasis when a merge does not specify one", () => {
    rememberContact(makeFullAdvert(), accountId);
    rememberContact({ publicKey: samplePublicKey, advName: "UpdatedName" }, accountId);
    const entry = getContactByPubkey(samplePublicKey, accountId)!;
    expect(entry.identityBasis).toBe("firmware-advert-verified");
  });

  it("does not downgrade verified identityBasis when SelfInfo merges onto it", () => {
    rememberContact(
      {
        publicKey: samplePublicKey,
        advName: "FromAdvert",
        lastAdvert: 1000,
        identityBasis: "firmware-advert-verified",
      },
      accountId,
    );
    expect(getContactByPubkey(samplePublicKey, accountId)!.identityBasis).toBe(
      "firmware-advert-verified",
    );
    rememberSelfInfo(
      {
        publicKey: samplePublicKey,
        name: "MyNode",
        advLat: 0,
        advLon: 0,
      },
      accountId,
    );
    expect(getContactByPubkey(samplePublicKey, accountId)!.identityBasis).toBe(
      "firmware-advert-verified",
    );
  });

  it("upgrades identityBasis to verified when a verified source follows an unknown one", () => {
    rememberSelfInfo(
      {
        publicKey: samplePublicKey,
        name: "MyNode",
        advLat: 0,
        advLon: 0,
      },
      accountId,
    );
    expect(getContactByPubkey(samplePublicKey, accountId)!.identityBasis).toBe("unknown");
    rememberContact(
      {
        publicKey: samplePublicKey,
        advName: "FromAdvert",
        lastAdvert: 1000,
        identityBasis: "firmware-advert-verified",
      },
      accountId,
    );
    expect(getContactByPubkey(samplePublicKey, accountId)!.identityBasis).toBe(
      "firmware-advert-verified",
    );
  });

  it("round-trips identityBasis through persistence", () => {
    rememberContact(makeFullAdvert(), accountId);
    resetContactBookForTests();
    const entry = getContactByPubkey(samplePublicKey, accountId)!;
    expect(entry.identityBasis).toBe("firmware-advert-verified");
  });

  it("sets identityBasis=unknown for v1 migration rows", () => {
    const path = join(tmpdir(), "meshcore-contact-book-v1-identity.json");
    setContactBookPathForTests(path);
    writeFileSync(
      path,
      JSON.stringify([{ publicKeyHex: bytesToHex(samplePublicKey), name: "LegacyNode" }]),
    );
    resetContactBookForTests();
    const entry = getContactByPubkey(samplePublicKey, accountId)!;
    expect(entry.identityBasis).toBe("unknown");
  });

  it("sets source=contact-sync and discoveredAt for SelfInfo", () => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000_000);

    rememberSelfInfo(
      {
        publicKey: samplePublicKey,
        name: "MyNode",
        advLat: 12345000,
        advLon: -54321000,
      },
      accountId,
    );

    const entry = getContactByPubkey(samplePublicKey, accountId)!;
    expect(entry.source).toBe("contact-sync" satisfies ContactSource);
    expect(entry.discoveredAt).toBe(20_000);
  });

  it("preserves source and discoveredAt across subsequent remembers", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    rememberContact(makeFullAdvert(), accountId);

    vi.setSystemTime(20_000_000);
    rememberContact(
      {
        publicKey: samplePublicKey,
        advName: "UpdatedName",
        lastAdvert: 2_000_000_000,
      },
      accountId,
    );

    const entry = getContactByPubkey(samplePublicKey, accountId)!;
    expect(entry.source).toBe("advert");
    expect(entry.discoveredAt).toBe(10_000);
  });

  it("backfills source=contact-sync and discoveredAt=lastAdvert when loading a v2 file without them", () => {
    vi.useFakeTimers();
    vi.setSystemTime(50_000_000);

    const path = join(tmpdir(), "meshcore-contact-book-no-source.json");
    setContactBookPathForTests(path);
    writeFileSync(
      path,
      JSON.stringify({
        version: 2,
        contacts: [
          {
            publicKeyHex: bytesToHex(samplePublicKey),
            type: 1,
            flags: 2,
            outPathLen: 2,
            outPathHex: "00".repeat(64),
            advName: "LegacySource",
            lastAdvert: 30_000,
            advLat: 11111111,
            advLon: 22222222,
            lastMod: 99,
          },
        ],
      }),
    );

    resetContactBookForTests();

    const loaded = getContactByPubkey(samplePublicKey, accountId)!;
    expect(loaded.source).toBe("contact-sync");
    expect(loaded.discoveredAt).toBe(30_000);
  });

  it("backfills discoveredAt=now when loading a v2 file with no source and no lastAdvert", () => {
    vi.useFakeTimers();
    vi.setSystemTime(60_000_000);

    const path = join(tmpdir(), "meshcore-contact-book-no-source-no-advert.json");
    setContactBookPathForTests(path);
    writeFileSync(
      path,
      JSON.stringify({
        version: 2,
        contacts: [
          {
            publicKeyHex: bytesToHex(samplePublicKey),
            type: 0,
            flags: 0,
            outPathLen: 0,
            outPathHex: "00".repeat(64),
            advName: "NoAdvert",
            lastAdvert: 0,
            advLat: 0,
            advLon: 0,
            lastMod: 0,
          },
        ],
      }),
    );

    resetContactBookForTests();

    const loaded = getContactByPubkey(samplePublicKey, accountId)!;
    expect(loaded.source).toBe("contact-sync");
    expect(loaded.discoveredAt).toBe(60_000);
  });

  it("round-trips source and discoveredAt through persistence", () => {
    vi.useFakeTimers();
    vi.setSystemTime(12_000_000);
    rememberContact(makeFullAdvert(), accountId);
    vi.useRealTimers();

    resetContactBookForTests();
    const entry = getContactByPubkey(samplePublicKey, accountId)!;
    expect(entry.source).toBe("advert");
    expect(entry.discoveredAt).toBe(12_000);

    const raw = JSON.parse(readFileSync(contactBookPath, "utf8"));
    expect(raw.contacts[0].source).toBe("advert");
    expect(raw.contacts[0].discoveredAt).toBe(12_000);
  });

  it("formats the 12-hex contact prefix", () => {
    const entry = makeFullAdvert();
    expect(formatContactPrefix(entry)).toBe(
      bytesToHex(samplePublicKey.slice(0, 6)).toLowerCase(),
    );
  });

  it("persists lat/lon in decimal degrees alongside raw advLat/advLon", () => {
    rememberContact(makeFullAdvert(), accountId);

    const raw = JSON.parse(readFileSync(contactBookPath, "utf8"));
    expect(raw.version).toBe(2);
    expect(raw.contacts).toHaveLength(1);
    const row = raw.contacts[0];
    expect(row.advLat).toBe(48858900);
    expect(row.advLon).toBe(2294500);
    expect(row.lat).toBe(48.8589);
    expect(row.lon).toBe(2.2945);
  });

  it("writes decimal-degree coords for negative lat/lon", () => {
    rememberContact(
      {
        publicKey: samplePublicKey,
        advName: "SouthWest",
        advLat: -33_868800,
        advLon: -151_209300,
      },
      accountId,
    );

    const raw = JSON.parse(readFileSync(contactBookPath, "utf8"));
    const row = raw.contacts[0];
    expect(row.advLat).toBe(-33_868800);
    expect(row.advLon).toBe(-151_209300);
    expect(row.lat).toBe(-33.8688);
    expect(row.lon).toBe(-151.2093);
  });

  it("updates decimal-degree coords when raw coords change", () => {
    rememberContact(makeFullAdvert(), accountId);
    rememberContact(
      {
        publicKey: samplePublicKey,
        advLat: 50000000,
        advLon: 10000000,
        lastAdvert: 2_000_000_000,
      },
      accountId,
    );
    flushContactBookWrites();

    const raw = JSON.parse(readFileSync(contactBookPath, "utf8"));
    const row = raw.contacts[0];
    expect(row.advLat).toBe(50000000);
    expect(row.advLon).toBe(10000000);
    expect(row.lat).toBe(50);
    expect(row.lon).toBe(10);
  });

  describe("file write coalescing", () => {
    const key = (i: number) => hexToBytes(i.toString(16).padStart(64, "0"));
    const names = () =>
      (JSON.parse(readFileSync(contactBookPath, "utf8")).contacts as Array<{ advName: string }>).map(
        (c) => c.advName,
      );
    const remember = (i: number) =>
      rememberContact({ publicKey: key(i), advName: `Node${i}`, lastAdvert: i }, accountId);

    it("writes the first change at once and the rest of a burst together", () => {
      vi.useFakeTimers();
      remember(1);
      expect(names()).toEqual(["Node1"]);
      const inode = statSync(contactBookPath).ino;
      for (let i = 2; i <= 200; i++) remember(i);
      vi.advanceTimersByTime(CONTACT_BOOK_WRITE_INTERVAL_MS - 1);
      // Every write replaces the file, so an unchanged inode means no write.
      expect(statSync(contactBookPath).ino).toBe(inode);
      expect(getContactBookEntries(accountId)).toHaveLength(200);
      vi.advanceTimersByTime(1);
      expect(names()).toHaveLength(200);
    });

    it("writes at once again after a quiet period", () => {
      vi.useFakeTimers();
      remember(1);
      vi.advanceTimersByTime(CONTACT_BOOK_WRITE_INTERVAL_MS);
      remember(2);
      expect(names()).toEqual(["Node1", "Node2"]);
    });

    it("flushes pending changes on request", () => {
      remember(1);
      remember(2);
      expect(names()).toEqual(["Node1"]);
      flushContactBookWrites();
      expect(names()).toEqual(["Node1", "Node2"]);
    });

    it("turns a batch into one write and one change event per account", () => {
      const listener = vi.fn();
      onContactBookChange(listener);
      batchContactBookChanges(() => {
        for (let i = 1; i <= 50; i++) remember(i);
        rememberContact({ publicKey: key(1), advName: "Other" }, "other-account");
        expect(listener).not.toHaveBeenCalled();
      });
      expect(listener.mock.calls.map(([id]) => id)).toEqual([accountId, "other-account"]);
      expect(names()).toHaveLength(51);
    });

    it("keeps the changes made before a batch failed", () => {
      expect(() =>
        batchContactBookChanges(() => {
          remember(1);
          throw new Error("boom");
        }),
      ).toThrow("boom");
      expect(names()).toEqual(["Node1"]);
      flushContactBookWrites();
      remember(2);
      expect(names()).toEqual(["Node1", "Node2"]);
    });
  });

  describe("contact book cap and eviction (issue #27)", () => {
    function makeKey(index: number): Uint8Array {
      const hex = index.toString(16).padStart(64, "0");
      return hexToBytes(hex);
    }

    it("enforces a configured max entry count", () => {
      for (let i = 1; i <= 5; i++) {
        rememberContact(
          {
            publicKey: makeKey(i),
            advName: `Node${i}`,
            lastAdvert: i * 1000,
          },
          accountId,
          3,
        );
      }

      const entries = getContactBookEntries(accountId);
      expect(entries).toHaveLength(3);
      // The three newest (highest lastAdvert) entries should remain.
      expect(entries.map((e) => e.advName).sort()).toEqual(["Node3", "Node4", "Node5"]);
    });

    it("evicts the stalest advert-sourced entry by lastAdvert then discoveredAt", () => {
      vi.useFakeTimers();
      const base = 1_000_000;

      // Three advert entries with the same lastAdvert but different discovery times.
      for (let i = 1; i <= 3; i++) {
        vi.setSystemTime(base + i * 1000);
        rememberContact(
          {
            publicKey: makeKey(i),
            advName: `Stale${i}`,
            lastAdvert: base,
          },
          accountId,
          2,
        );
      }

      const entries = getContactBookEntries(accountId);
      expect(entries).toHaveLength(2);
      // Stale1 (oldest discoveredAt) is evicted.
      expect(entries.some((e) => e.advName === "Stale1")).toBe(false);
      expect(entries.map((e) => e.advName).sort()).toEqual(["Stale2", "Stale3"]);
      vi.useRealTimers();
    });

    it("never evicts contact-sync sourced entries even when over cap", () => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);

      // Fill beyond the cap with contact-sync entries only.
      for (let i = 1; i <= 3; i++) {
        rememberSelfInfo(
          {
            publicKey: makeKey(i),
            name: `Sync${i}`,
            advLat: 0,
            advLon: 0,
          },
          accountId,
          2,
        );
      }

      const entries = getContactBookEntries(accountId);
      // Sync entries are protected, so the cap is allowed to overshoot.
      expect(entries).toHaveLength(3);
      expect(entries.every((e) => e.source === "contact-sync")).toBe(true);
      vi.useRealTimers();
    });

    it("prefers evicting advert entries before protected sync entries when mixed", () => {
      vi.useFakeTimers();
      vi.setSystemTime(1000);
      rememberSelfInfo(
        {
          publicKey: makeKey(1),
          name: "Sync",
          advLat: 0,
          advLon: 0,
        },
        accountId,
        2,
      );

      vi.setSystemTime(2000);
      rememberContact(
        {
          publicKey: makeKey(2),
          advName: "OldAdvert",
          lastAdvert: 100,
        },
        accountId,
        2,
      );

      vi.setSystemTime(3000);
      rememberContact(
        {
          publicKey: makeKey(3),
          advName: "NewAdvert",
          lastAdvert: 200,
        },
        accountId,
        2,
      );

      const entries = getContactBookEntries(accountId);
      expect(entries).toHaveLength(2);
      expect(entries.some((e) => e.advName === "Sync")).toBe(true);
      expect(entries.some((e) => e.advName === "OldAdvert")).toBe(false);
      expect(entries.some((e) => e.advName === "NewAdvert")).toBe(true);
      vi.useRealTimers();
    });
  });

  it("survives a v2 row with malformed outPathHex without losing the pubkey", () => {
    const goodKey = hexToBytes(
      "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
    );
    const badKey = hexToBytes(
      "11223344556677889900aabbccddeeff00112233445566778899aabbccddeeff",
    );
    const goodOutPath = new Uint8Array(64);
    goodOutPath[0] = 0xab;

    const path = join(tmpdir(), "meshcore-contact-book-bad-outpath.json");
    setContactBookPathForTests(path);
    writeFileSync(
      path,
      JSON.stringify({
        version: 2,
        contacts: [
          {
            publicKeyHex: bytesToHex(goodKey),
            type: 1,
            flags: 2,
            outPathLen: 1,
            outPathHex: bytesToHex(goodOutPath),
            advName: "GoodNode",
            lastAdvert: 100,
            advLat: 11111111,
            advLon: 22222222,
            lastMod: 99,
          },
          {
            publicKeyHex: bytesToHex(badKey),
            type: 1,
            flags: 2,
            outPathLen: 1,
            outPathHex: "not-even-hex!", // malformed
            advName: "BadPathNode",
            lastAdvert: 200,
            advLat: 33333333,
            advLon: 44444444,
            lastMod: 88,
          },
        ],
      }),
    );

    resetContactBookForTests();

    const entries = getContactBookEntries();
    expect(entries).toHaveLength(2);

    const goodEntry = resolveContactByPrefix(
      bytesToHex(goodKey.slice(0, 6)).toLowerCase(),
      accountId,
    )!;
    expect(goodEntry.publicKey).toEqual(goodKey);
    expect(goodEntry.outPath[0]).toBe(0xab);
    expect(goodEntry.advName).toBe("GoodNode");

    const badEntry = resolveContactByPrefix(
      bytesToHex(badKey.slice(0, 6)).toLowerCase(),
      accountId,
    )!;
    expect(badEntry.publicKey).toEqual(badKey);
    expect(badEntry.outPath).toEqual(new Uint8Array(64));
    expect(badEntry.advName).toBe("BadPathNode");
    expect(badEntry.advLat).toBe(33333333);
  });
});
