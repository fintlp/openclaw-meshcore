import { createServer, type AddressInfo, type Server } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectMeshcoreDevice, getMeshcoreDevice } from "./device-client.js";
import { probeMeshcore } from "./probe.js";
import { diagnoseMeshcoreProbeFailure } from "./setup-detect.js";
import type { CoreConfig } from "./types.js";

// Real sockets and the real meshcore.js, on loopback: the library hides the
// reason of a failed connect, which a fake connection cannot show.

const HOST = "127.0.0.1";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, HOST, resolve));
  return (server.address() as AddressInfo).port;
}

async function closedPort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("failed connects against real sockets", () => {
  let server: Server | undefined;

  beforeEach(() => {
    // meshcore.js prints every socket error itself.
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    server?.close();
    server = undefined;
  });

  it("reports a refused port with its reason, long before the connect timeout", async () => {
    const port = await closedPort();
    const started = Date.now();
    await expect(connectMeshcoreDevice({ accountId: "refused", host: HOST, port })).rejects.toThrow(
      `connect ECONNREFUSED ${HOST}:${port}`,
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(getMeshcoreDevice("refused")).toBeUndefined();
  });

  it("the setup probe says that nothing is listening, not that the slot is busy", async () => {
    const port = await closedPort();
    const probe = await probeMeshcore({ channels: { meshcore: { host: HOST, port } } } as CoreConfig);
    expect(probe.ok).toBe(false);
    expect(diagnoseMeshcoreProbeFailure({ host: HOST, port, error: probe.error }).summary).toBe(
      `Nothing is listening on ${HOST}:${port}.`,
    );
  });

  it("a node that accepts and then drops the connection still gets the busy-slot hint", async () => {
    server = createServer((socket) => socket.destroy());
    const port = await listen(server);
    const probe = await probeMeshcore({ channels: { meshcore: { host: HOST, port } } } as CoreConfig);
    expect(probe.ok).toBe(false);
    expect(diagnoseMeshcoreProbeFailure({ host: HOST, port, error: probe.error }).summary).toMatch(/dropped it/);
  });

  it("a connect call that throws rejects instead of becoming an unhandled rejection", async () => {
    await expect(connectMeshcoreDevice({ accountId: "bad-port", host: HOST, port: 70_000 })).rejects.toThrow(/port/i);
    expect(getMeshcoreDevice("bad-port")).toBeUndefined();
  });
});
