import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LINK_WATCHDOG_SECONDS,
  resolveLinkWatchdogMs,
  startLinkWatchdog,
} from "./link-watchdog.js";

describe("resolveLinkWatchdogMs", () => {
  it("defaults to 300 s, 0 is off, small values are raised to 60 s", () => {
    expect(DEFAULT_LINK_WATCHDOG_SECONDS).toBe(300);
    expect(resolveLinkWatchdogMs(undefined)).toBe(300_000);
    expect(resolveLinkWatchdogMs(0)).toBe(0);
    expect(resolveLinkWatchdogMs(-5)).toBe(0);
    expect(resolveLinkWatchdogMs(10)).toBe(60_000);
    expect(resolveLinkWatchdogMs(120)).toBe(120_000);
    expect(resolveLinkWatchdogMs(Number.NaN)).toBe(300_000);
  });
});

describe("startLinkWatchdog", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires once after the silence limit and stops", () => {
    const onSilent = vi.fn();
    startLinkWatchdog({ timeoutMs: 90_000, checkEveryMs: 10_000, onSilent });
    vi.advanceTimersByTime(80_000);
    expect(onSilent).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10_000);
    expect(onSilent).toHaveBeenCalledTimes(1);
    expect(onSilent.mock.calls[0][0]).toBeGreaterThanOrEqual(90_000);
    vi.advanceTimersByTime(600_000);
    expect(onSilent).toHaveBeenCalledTimes(1);
  });

  it("touch resets the silence", () => {
    const onSilent = vi.fn();
    const dog = startLinkWatchdog({ timeoutMs: 90_000, checkEveryMs: 10_000, onSilent });
    for (let i = 0; i < 30; i += 1) {
      vi.advanceTimersByTime(60_000);
      dog.touch();
    }
    expect(onSilent).not.toHaveBeenCalled();
  });

  it("stop prevents a trip and timeout 0 never arms", () => {
    const onSilent = vi.fn();
    const dog = startLinkWatchdog({ timeoutMs: 90_000, onSilent });
    dog.stop();
    dog.stop();
    startLinkWatchdog({ timeoutMs: 0, onSilent });
    vi.advanceTimersByTime(3_600_000);
    expect(onSilent).not.toHaveBeenCalled();
  });

  it("swallows errors from callbacks", () => {
    const dog = startLinkWatchdog({
      timeoutMs: 60_000,
      checkEveryMs: 10_000,
      onSilent: () => {
        throw new Error("boom");
      },
      onActivity: () => {
        throw new Error("boom");
      },
    });
    expect(() => dog.touch()).not.toThrow();
    expect(() => vi.advanceTimersByTime(120_000)).not.toThrow();
  });

  it("reports activity at most every activityReportMs", () => {
    const onActivity = vi.fn();
    const dog = startLinkWatchdog({ timeoutMs: 0, onSilent: vi.fn(), onActivity, activityReportMs: 30_000 });
    dog.touch();
    dog.touch();
    expect(onActivity).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(30_000);
    dog.touch();
    expect(onActivity).toHaveBeenCalledTimes(2);
  });
});
