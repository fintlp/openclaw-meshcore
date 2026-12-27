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


describe("station statistics poll (B-48)", () => {
  afterEach(() => {
    vi.useRealTimers();
    clearAirtimeState();
  });

  const radio = { noiseFloor: -110, lastRssi: -90, lastSnr: 5, txAirSecs: 100, rxAirSecs: 200 };
  const core = { batteryMilliVolts: 4000, uptimeSecs: 60, errors: 0, queueLen: 0 };
  const packets = { recv: 5, sent: 2, nSentFlood: 1, nSentDirect: 1, nRecvFlood: 3, nRecvDirect: 2, nRecvErrors: 0 };

  it("asks core and packets on the first and every fifth radio sample, in sequence, and reports them", async () => {
    vi.useFakeTimers();
    let active = 0;
    let overlap = false;
    const wrap = <T>(value: T) =>
      vi.fn(async () => {
        active += 1;
        if (active > 1) overlap = true;
        await Promise.resolve();
        active -= 1;
        return { data: value as Record<string, unknown> };
      });
    const getStatsRadio = wrap(radio);
    const getStatsCore = wrap(core);
    const getStatsPackets = wrap(packets);
    const onStationStats = vi.fn();
    const stop = startNodeAirtimeSampler({
      connection: { getStatsRadio, getStatsCore, getStatsPackets },
      accountId: "st1",
      onStationStats,
      now: () => NOW,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(onStationStats).toHaveBeenCalledTimes(1);
    expect(onStationStats.mock.calls[0]![0]).toMatchObject({
      core: { batteryMv: 4000 },
      radio: { noiseFloor: -110 },
      packets: { recv: 5, recvErrors: 0 },
    });
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(getStatsRadio).toHaveBeenCalledTimes(5);
    expect(getStatsCore).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getStatsCore).toHaveBeenCalledTimes(2);
    expect(getStatsPackets).toHaveBeenCalledTimes(2);
    expect(onStationStats).toHaveBeenCalledTimes(2);
    expect(overlap).toBe(false);
    stop();
  });

  it("asks further questions only after the counters, and survives when they fail", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const ask = (name: string, data: Record<string, unknown>) => async () => {
      order.push(name);
      return { data };
    };
    const stop = startNodeAirtimeSampler({
      connection: { getStatsRadio: ask("radio", radio), getStatsPackets: ask("packets", packets) },
      accountId: "st-after",
      onStationStats: () => order.push("stats"),
      afterStationStats: async () => {
        order.push("after");
        throw new Error("must not break the sampler");
      },
      statsEvery: 2,
      now: () => NOW,
    });
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(order).toEqual(["radio", "packets", "stats", "after", "radio", "radio", "packets", "stats", "after"]);
    stop();
  });

  it("keeps radio stats and the airtime counter when core/packets fail, and stops asking after three failures", async () => {
    vi.useFakeTimers();
    const getStatsRadio = vi.fn(async () => ({ data: radio }));
    const getStatsCore = vi.fn(async () => {
      throw new Error("Err");
    });
    const getStatsPackets = vi.fn(async () => {
      throw new Error("Err");
    });
    const onStationStats = vi.fn(() => {
      throw new Error("callback must not break the sampler");
    });
    const stop = startNodeAirtimeSampler({
      connection: { getStatsRadio, getStatsCore, getStatsPackets },
      accountId: "st2",
      onStationStats,
      statsEvery: 1,
      now: () => NOW,
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(getStatsRadio).toHaveBeenCalledTimes(6);
    expect(getStatsCore).toHaveBeenCalledTimes(3);
    expect(getStatsPackets).toHaveBeenCalledTimes(3);
    expect(onStationStats).toHaveBeenCalledTimes(6);
    expect(onStationStats.mock.calls[5]![0]).toEqual({
      capturedAt: new Date(NOW).toISOString(),
      radio: { noiseFloor: -110, lastRssi: -90, lastSnr: 5, txAirSecs: 100, rxAirSecs: 200 },
    });
    expect(getNodeAirtime("st2")).toBeDefined();
    stop();
  });

  it("counts failures per stats type: a missing core group neither stops packets nor keeps itself asked", async () => {
    vi.useFakeTimers();
    const getStatsRadio = vi.fn(async () => ({ data: radio }));
    const getStatsCore = vi.fn(async () => {
      throw new Error("Err");
    });
    const getStatsPackets = vi.fn(async () => ({ data: packets }));
    const onStationStats = vi.fn();
    const stop = startNodeAirtimeSampler({
      connection: { getStatsRadio, getStatsCore, getStatsPackets },
      accountId: "st4",
      onStationStats,
      statsEvery: 1,
      now: () => NOW,
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(getStatsCore).toHaveBeenCalledTimes(3);
    expect(getStatsPackets).toHaveBeenCalledTimes(6);
    expect(onStationStats.mock.calls[5]![0]).toMatchObject({ packets: { recv: 5 } });
    stop();
  });

  it("asks nothing extra without a callback", async () => {
    vi.useFakeTimers();
    const getStatsRadio = vi.fn(async () => ({ data: radio }));
    const getStatsCore = vi.fn(async () => ({ data: core }));
    const stop = startNodeAirtimeSampler({ connection: { getStatsRadio, getStatsCore }, accountId: "st3" });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(getStatsCore).not.toHaveBeenCalled();
    stop();
  });
});
