import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreConfig } from "./types.js";

const { connectMock, disconnectMock, getDeviceMock } = vi.hoisted(() => ({
  connectMock: vi.fn(),
  disconnectMock: vi.fn(),
  getDeviceMock: vi.fn(),
}));

vi.mock("./device-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./device-client.js")>();
  return {
    ...actual,
    connectMeshcoreDevice: connectMock,
    disconnectMeshcoreDevice: disconnectMock,
    getMeshcoreDevice: getDeviceMock,
  };
});

import { probeMeshcore } from "./probe.js";

const cfg = { channels: { meshcore: { host: "192.0.2.10", port: 5000 } } } as CoreConfig;

const selfInfo = { publicKey: new Uint8Array([0xab, 0xcd]), name: "shelf-1" };

describe("probeMeshcore", () => {
  beforeEach(() => {
    connectMock.mockReset();
    disconnectMock.mockReset();
    getDeviceMock.mockReset();
  });

  it("reports from the live channel connection and never dials the node", async () => {
    getDeviceMock.mockReturnValue({
      accountId: "default",
      connected: true,
      selfInfo,
      deviceInfo: { firmware_build_date: "2026-10-01", manufacturerModel: "Heltec V4" },
      batteryMv: 4100,
    });

    const result = await probeMeshcore(cfg);

    expect(result.ok).toBe(true);
    expect(result.selfInfo).toMatchObject({ nodeId: "!abcd", longName: "shelf-1", batteryMv: 4100 });
    expect(connectMock).not.toHaveBeenCalled();
    expect(disconnectMock).not.toHaveBeenCalled();
  });

  it("does not take the slot while the channel is still connecting", async () => {
    getDeviceMock.mockReturnValue({ accountId: "default", connected: false });

    const result = await probeMeshcore(cfg);

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/probe skipped/);
    expect(connectMock).not.toHaveBeenCalled();
    expect(disconnectMock).not.toHaveBeenCalled();
  });

  it("dials and releases the node when no channel connection exists", async () => {
    getDeviceMock.mockReturnValue(undefined);
    connectMock.mockResolvedValue({ accountId: "default", connected: true, selfInfo });

    const result = await probeMeshcore(cfg);

    expect(result.ok).toBe(true);
    expect(typeof result.latencyMs).toBe("number");
    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(disconnectMock).toHaveBeenCalledTimes(1);
  });

  it("returns the dial error when no channel connection exists", async () => {
    getDeviceMock.mockReturnValue(undefined);
    connectMock.mockRejectedValue(new Error("MeshCore TCP socket closed before connected"));

    const result = await probeMeshcore(cfg);

    expect(result.ok).toBe(false);
    expect(result.error).toBe("MeshCore TCP socket closed before connected");
  });
});
