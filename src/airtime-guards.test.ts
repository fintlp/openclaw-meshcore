import { afterEach, describe, expect, it, vi } from "vitest";
import { MeshcoreConfigSchema } from "./config-schema.js";
import {
  AIRTIME_BUDGET_DEFAULTS,
  airtimeUsedMs,
  assertAirtimeBudget,
  clearAirtimeState,
  getNodeAirtime,
  NODE_AIRTIME_MAX_AGE_MS,
  recordNodeTxCounter,
  resolveAirtimeBudget,
} from "./airtime-budget.js";
import { startNodeAirtimeSampler } from "./node-airtime-sampler.js";
import { SendRateLimitExceededError } from "./rate-limit.js";

const budget = resolveAirtimeBudget(undefined);
const base = { accountId: "default", budget, channelLabel: "MeshCore", configPath: "channels.meshcore.airtimeBudget" };
const NOW = 1_800_000_000_000;

describe("MeshCore guard defaults", () => {
  it("ceiling 10%, flood weight 2, no channel-utilization brake (MeshCore reports none)", () => {
    expect(AIRTIME_BUDGET_DEFAULTS).toMatchObject({ nodeCeilingPercent: 10, floodWeight: 2, busyChannelPercent: 0 });
    expect(resolveAirtimeBudget({ floodWeight: 0.5 }).floodWeight).toBe(2);
    expect(resolveAirtimeBudget({ floodWeight: 4 }).floodWeight).toBe(4);
  });
});

describe("measured node ceiling from txAirSecs", () => {
  afterEach(() => clearAirtimeState());

  it("refuses when the node's measured hour plus this message would pass 10%, and charges nothing", () => {
    recordNodeTxCounter("default", 10_000, NOW - 30 * 60_000);
    recordNodeTxCounter("default", 10_342, NOW); // 342 s in the last 30 min = 9.5% of an hour
    expect(getNodeAirtime("default")?.txPercent).toBeCloseTo(9.5, 5);
    let error: unknown;
    try {
      assertAirtimeBudget({ ...base, packetMs: [20_000], now: NOW });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(SendRateLimitExceededError);
    expect((error as Error).message).toMatch(/node airtime ceiling reached: the node measures 9\.50%/);
    expect(airtimeUsedMs("default", budget, NOW)).toBe(0);
    expect(() => assertAirtimeBudget({ ...base, packetMs: [10_000], now: NOW })).not.toThrow();
  });

  it("ignores a stale measurement", () => {
    recordNodeTxCounter("default", 0, NOW - 50 * 60_000);
    recordNodeTxCounter("default", 360, NOW - 10 * 60_000);
    expect(NODE_AIRTIME_MAX_AGE_MS).toBe(300_000);
    expect(() => assertAirtimeBudget({ ...base, packetMs: [5_000], now: NOW })).not.toThrow();
  });
});

describe("startNodeAirtimeSampler", () => {
  afterEach(() => {
    vi.useRealTimers();
    clearAirtimeState();
  });

  it("polls radio stats and feeds the counter", async () => {
    vi.useFakeTimers();
    let tx = 100;
    const getStatsRadio = vi.fn(async () => ({ data: { txAirSecs: tx } }));
    let clock = NOW;
    const stop = startNodeAirtimeSampler({ connection: { getStatsRadio }, accountId: "s1", now: () => clock });
    await vi.advanceTimersByTimeAsync(0);
    tx = 136;
    clock += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getStatsRadio).toHaveBeenCalledTimes(2);
    expect(getNodeAirtime("s1")?.txPercent).toBeCloseTo(1, 5);
    stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(getStatsRadio).toHaveBeenCalledTimes(2);
  });

  it("stops after three failures in a row (firmware without radio stats) and logs once", async () => {
    vi.useFakeTimers();
    const getStatsRadio = vi.fn(async () => {
      throw new Error("Err");
    });
    const log = vi.fn();
    startNodeAirtimeSampler({ connection: { getStatsRadio }, accountId: "s2", log });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(getStatsRadio).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toMatch(/radio stats unavailable.*measured airtime ceiling off/);
    expect(getNodeAirtime("s2")).toBeUndefined();
  });

  it("times out a request that never answers, and is a no-op without the API", async () => {
    vi.useFakeTimers();
    const getStatsRadio = vi.fn(() => new Promise<never>(() => undefined));
    const log = vi.fn();
    startNodeAirtimeSampler({ connection: { getStatsRadio }, accountId: "s3", log, timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/timeout \(1000ms\)/));
    expect(startNodeAirtimeSampler({ connection: {}, accountId: "s4" })).toBeTypeOf("function");
  });
});

describe("loosening the limits", () => {
  afterEach(() => clearAirtimeState());

  it("accepts values above the EU868 defaults, up to 100, in config and at runtime", () => {
    const loose = resolveAirtimeBudget({ dutyCyclePercent: 50, nodeCeilingPercent: 60, floodWeight: 1 });
    expect(loose).toMatchObject({ dutyCyclePercent: 50, nodeCeilingPercent: 60, floodWeight: 1 });
    recordNodeTxCounter("default", 0, NOW - 30 * 60_000);
    recordNodeTxCounter("default", 1_440, NOW); // 40% of an hour
    expect(() => assertAirtimeBudget({ ...base, budget: loose, packetMs: [600_000], now: NOW })).not.toThrow();
    expect(
      MeshcoreConfigSchema.safeParse({ airtimeBudget: { dutyCyclePercent: 100, nodeCeilingPercent: 100, floodWeight: 1 } })
        .success,
    ).toBe(true);
    expect(MeshcoreConfigSchema.safeParse({ airtimeBudget: { dutyCyclePercent: 101 } }).success).toBe(false);
  });
});

