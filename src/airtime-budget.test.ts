import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AIRTIME_BUDGET_DEFAULTS,
  airtimeBudgetMs,
  airtimeUsedMs,
  assertAirtimeBudget,
  clearAirtimeState,
  getAccountRadio,
  loraTimeOnAirMs,
  resolveAirtimeBudget,
  setAccountRadio,
  setAirtimePersistDirForTests,
} from "./airtime-budget.js";
import {
  effectiveSendRateLimitConfig,
  fullChunkBytes,
  MESHCORE_FULL_CHUNK_BYTES,
  resolveAccountAirtime,
} from "./airtime-limits.js";
import {
  MESHCORE_FALLBACK_RADIO,
  meshcoreDmPacketBytes,
  meshcorePacketMs,
  meshcorePreambleSymbols,
  meshcoreRadioFromSelfInfo,
} from "./lora-radio.js";
import { SendRateLimitExceededError } from "./rate-limit.js";
import { MESHCORE_WIRE_CHUNK_LIMIT } from "./send.js";

const budget = resolveAirtimeBudget(undefined);
const base = { accountId: "default", budget, channelLabel: "MeshCore", configPath: "channels.meshcore.airtimeBudget" };

describe("MeshCore radio and packet sizes", () => {
  it("uses the firmware preamble: 32 symbols at SF8 and below, 16 above", () => {
    expect(meshcorePreambleSymbols(7)).toBe(32);
    expect(meshcorePreambleSymbols(8)).toBe(32);
    expect(meshcorePreambleSymbols(9)).toBe(16);
    expect(MESHCORE_FALLBACK_RADIO).toEqual({ bandwidthHz: 62_500, spreadingFactor: 8, codingRate: 8, preambleSymbols: 32 });
  });

  it("sizes a DM packet with header, path, hashes, MAC and AES padding", () => {
    expect(meshcoreDmPacketBytes(10)).toBe(22 + 16);
    expect(meshcoreDmPacketBytes(127)).toBe(22 + 144);
    expect(meshcoreDmPacketBytes(1_000)).toBe(255);
  });

  it("puts a full 127-byte DM on EU narrow at about 1.56 s", () => {
    expect(meshcorePacketMs(127, MESHCORE_FALLBACK_RADIO)).toBeCloseTo(1557.5, 0);
    expect(loraTimeOnAirMs(184, MESHCORE_FALLBACK_RADIO)).toBeCloseTo(1721.3, 0);
  });

  it("reads SelfInfo radio fields (bandwidth in Hz, coding rate 5..8) and rejects zeros", () => {
    expect(meshcoreRadioFromSelfInfo({ radioBw: 250_000, radioSf: 11, radioCr: 5 })).toEqual({
      bandwidthHz: 250_000,
      spreadingFactor: 11,
      codingRate: 5,
      preambleSymbols: 16,
    });
    expect(meshcoreRadioFromSelfInfo({ radioBw: 0, radioSf: 0, radioCr: 0 })).toBeUndefined();
    expect(meshcoreRadioFromSelfInfo(undefined)).toBeUndefined();
  });

  it("keeps the full-chunk size equal to the send path's wire limit", () => {
    expect(MESHCORE_FULL_CHUNK_BYTES).toBe(MESHCORE_WIRE_CHUNK_LIMIT);
    expect(fullChunkBytes(undefined)).toBe(127);
    expect(fullChunkBytes(60)).toBe(60);
    expect(fullChunkBytes(500)).toBe(127);
  });
});

describe("account radio settings", () => {
  afterEach(() => clearAirtimeState());

  it("falls back until the node reports, and ignores implausible values", () => {
    expect(getAccountRadio("a", MESHCORE_FALLBACK_RADIO)).toEqual({ radio: MESHCORE_FALLBACK_RADIO, reported: false });
    setAccountRadio("a", meshcoreRadioFromSelfInfo({ radioBw: 250_000, radioSf: 11, radioCr: 5 }));
    expect(getAccountRadio("a", MESHCORE_FALLBACK_RADIO).reported).toBe(true);
    setAccountRadio("a", { bandwidthHz: 1, spreadingFactor: 40, codingRate: 2, preambleSymbols: 16 });
    expect(getAccountRadio("a", MESHCORE_FALLBACK_RADIO).reported).toBe(false);
  });
});

describe("assertAirtimeBudget", () => {
  afterEach(() => clearAirtimeState());

  it("defaults to 9% of one hour (324 s)", () => {
    expect(budget).toEqual(AIRTIME_BUDGET_DEFAULTS);
    expect(airtimeBudgetMs(budget)).toBe(324_000);
  });

  it("charges up to the budget, then refuses the whole message without charging it", () => {
    const now = 1_000_000_000;
    for (let i = 0; i < 162; i += 1) {
      assertAirtimeBudget({ ...base, packetMs: [2_000], now: now + i });
    }
    let error: unknown;
    try {
      assertAirtimeBudget({ ...base, packetMs: [500, 500], now: now + 500 });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(SendRateLimitExceededError);
    expect((error as Error).message).toMatch(/MeshCore airtime budget reached: 324\.0 s on air.*9% duty cycle/);
    expect((error as SendRateLimitExceededError).retryAfterMs).toBe(3_600_000 - 500);
    expect(airtimeUsedMs("default", budget, now + 500)).toBe(324_000);
  });

  it("frees budget as charges age out, and does nothing when disabled", () => {
    const now = 2_000_000_000;
    assertAirtimeBudget({ ...base, packetMs: [324_000], now });
    expect(() => assertAirtimeBudget({ ...base, packetMs: [1], now: now + 1 })).toThrow(SendRateLimitExceededError);
    expect(() => assertAirtimeBudget({ ...base, packetMs: [1], now: now + 3_600_001 })).not.toThrow();
    const off = resolveAirtimeBudget({ enabled: false });
    expect(() => assertAirtimeBudget({ ...base, budget: off, packetMs: [10_000_000], now })).not.toThrow();
  });
});

describe("airtime persistence", () => {
  let dir: string | undefined;
  afterEach(() => {
    clearAirtimeState();
    setAirtimePersistDirForTests(undefined);
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it("survives a restart (in-memory state dropped) in a 0600 file", () => {
    dir = mkdtempSync(join(tmpdir(), "meshcore-airtime-"));
    setAirtimePersistDirForTests(dir);
    const now = Date.now();
    assertAirtimeBudget({ ...base, packetMs: [300_000], now });
    const file = join(dir, "meshcore-airtime-default.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, charges: [[now, 300_000]] });
    clearAirtimeState();
    expect(() => assertAirtimeBudget({ ...base, packetMs: [30_000], now: now + 2 })).toThrow(SendRateLimitExceededError);
  });

  it("starts empty on a corrupt file and logs a failed write", () => {
    dir = mkdtempSync(join(tmpdir(), "meshcore-airtime-"));
    setAirtimePersistDirForTests(dir);
    writeFileSync(join(dir, "meshcore-airtime-default.json"), "{not json");
    expect(airtimeUsedMs("default", budget, Date.now())).toBe(0);

    clearAirtimeState();
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "");
    setAirtimePersistDirForTests(blocked);
    const log = vi.fn();
    assertAirtimeBudget({ ...base, packetMs: [1_000], now: 7, log });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/state write failed/));
  });
});

describe("effectiveSendRateLimitConfig", () => {
  afterEach(() => clearAirtimeState());

  it("derives the packet limit from the airtime budget: 34 per 10 min on EU narrow", () => {
    const airtime = resolveAccountAirtime("default", undefined);
    expect(effectiveSendRateLimitConfig({ sendRateLimit: undefined, airtime, chunkLimitBytes: 127 })).toEqual({
      enabled: true,
      maxSends: 34,
      windowMs: 600_000,
    });
  });

  it("follows the node's reported settings (SF12 / 62.5 kHz allows 2)", () => {
    setAccountRadio("default", meshcoreRadioFromSelfInfo({ radioBw: 62_500, radioSf: 12, radioCr: 8 }));
    const airtime = resolveAccountAirtime("default", undefined);
    expect(effectiveSendRateLimitConfig({ sendRateLimit: undefined, airtime, chunkLimitBytes: 127 }).maxSends).toBe(2);
  });

  it("keeps an explicit maxSends, and the fixed 20 when the airtime budget is off", () => {
    const airtime = resolveAccountAirtime("default", undefined);
    expect(effectiveSendRateLimitConfig({ sendRateLimit: { maxSends: 5 }, airtime, chunkLimitBytes: 127 }).maxSends).toBe(5);
    const off = resolveAccountAirtime("default", { enabled: false });
    expect(effectiveSendRateLimitConfig({ sendRateLimit: undefined, airtime: off, chunkLimitBytes: 127 }).maxSends).toBe(20);
  });
});
