import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resetNodeStatusStateForTests,
  setNodeStatusPathForTests,
  updateNodeStatusOps,
  writeNodeStatusSnapshot,
} from "./node-status.js";

// updateNodeStatusOps runs inside the meshcore.js disconnect listener, which
// the library calls from a timer. A throw there would exit the gateway, so a
// failed status write must be contained (review backlog item 3).

afterEach(() => {
  resetNodeStatusStateForTests();
  vi.restoreAllMocks();
});

function unwritablePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "meshcore-node-status-"));
  const blocker = join(dir, "not-a-dir");
  writeFileSync(blocker, "x");
  // The parent "directory" is a regular file, so mkdir and write both fail.
  return join(blocker, "node-status.json");
}

describe("node-status writes are best effort", () => {
  it("updateNodeStatusOps does not throw when the file cannot be written, and warns once", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    setNodeStatusPathForTests(unwritablePath());
    expect(() =>
      updateNodeStatusOps({ connectionState: "disconnected", since: new Date().toISOString() }),
    ).not.toThrow();
    expect(() => updateNodeStatusOps({ batteryMv: 4100 })).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("writeNodeStatusSnapshot does not throw when the file cannot be written", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    setNodeStatusPathForTests(unwritablePath());
    expect(() =>
      writeNodeStatusSnapshot(
        {
          type: 1,
          txPower: 22,
          maxTxPower: 22,
          publicKey: new Uint8Array(32),
          advLat: 0,
          advLon: 0,
          reserved: new Uint8Array(0),
          manualAddContacts: 0,
          radioFreq: 869525,
          radioBw: 250,
          radioSf: 11,
          radioCr: 5,
          name: "test",
        },
        { connectionState: "connected", since: Date.now(), reconnectCount: 0 },
      ),
    ).not.toThrow();
  });
});
