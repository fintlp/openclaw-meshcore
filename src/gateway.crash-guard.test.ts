import { afterEach, describe, expect, it, vi } from "vitest";

// OpenClaw exits the gateway process on an uncaught exception. The hourly
// durability maintenance runs in a timer, so a SQLite error there must be
// contained (review backlog item 2).

const checkpoint = vi.fn(() => {
  throw new Error("SQLITE_IOERR: disk I/O error");
});
const prune = vi.fn(() => ({ removed: 0 }));

vi.mock("./durability.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./durability.js")>();
  return {
    ...actual,
    openDurabilityStore: async () => ({
      startupSweep: () => undefined,
      prune,
      checkpoint,
    }),
  };
});
vi.mock("./discovery-summary.js", () => ({
  ensureDiscoverySummarySync: () => {},
}));
vi.mock("./node-status.js", () => ({
  readNodeStatusSnapshot: () => null,
  updateNodeStatusOps: () => {},
}));
const monitorMock = vi.fn();
vi.mock("./monitor.js", () => ({
  monitorMeshcoreProvider: (...args: unknown[]) => monitorMock(...args),
}));

import { startMeshcoreGatewayAccount } from "./gateway.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("gateway durability maintenance timer", () => {
  it("contains a throwing checkpoint instead of letting it escape the timer", async () => {
    vi.useFakeTimers();
    monitorMock.mockImplementation(async () => ({ stop: () => undefined }));
    const logs: string[] = [];
    const ac = new AbortController();
    const run = startMeshcoreGatewayAccount({
      cfg: {} as never,
      accountId: "default",
      account: {
        accountId: "default",
        enabled: true,
        configured: true,
        transport: "tcp",
        host: "127.0.0.1",
        port: 5000,
        tls: false,
        serialPath: "",
        baudRate: 115200,
        config: { durability: { dbPath: "/nonexistent/crash-guard-test.sqlite" } },
      } as never,
      runtime: {} as never,
      abortSignal: ac.signal,
      setStatus: () => {},
      log: { info: (line: string) => logs.push(line) },
    });

    await vi.waitFor(() => {
      if (monitorMock.mock.calls.length === 0) {
        throw new Error("provider not started yet");
      }
    });

    expect(() => vi.advanceTimersByTime(3_600_000)).not.toThrow();
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(logs.some((line) => line.includes("durability checkpoint failed"))).toBe(true);

    ac.abort();
    await run;
  });
});
