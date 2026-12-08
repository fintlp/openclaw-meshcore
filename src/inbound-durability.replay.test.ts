import { describe, expect, it, vi } from "vitest";
import type { DurabilityStore } from "./durability.js";
import { intakeAndClaimInboundEvent, probeInboundDuplicate } from "./inbound-durability.js";
import type { MeshcoreInboundMessage } from "./types.js";

// #132: a DM matched outside the 24 h retransmit window is a replay and is
// dropped with its own log line, whatever the stored row's state.
const message = {
  messageId: "m1",
  target: "!aabbccddeeff",
  senderNodeId: "!aabbccddeeff",
  text: "open the gate",
  timestamp: 1700000000000,
  isGroup: false,
  meshChannel: 0,
} as unknown as MeshcoreInboundMessage;

function probe(dupe: ReturnType<DurabilityStore["findDuplicate"]>) {
  const log = vi.fn();
  const store = { findDuplicate: vi.fn(() => dupe) } as unknown as DurabilityStore;
  const result = probeInboundDuplicate({
    store,
    replayOf: undefined,
    accountId: "default",
    message,
    rawBody: message.text,
    commandDecision: { nativeAuthorized: false } as never,
    access: { ingress: { admission: "dispatch" } },
    runtime: { log } as never,
  });
  return { result, log };
}

describe("DM replay drop (#132)", () => {
  it("drops a replayed DM even when the stored row is still pending", () => {
    const { result, log } = probe({ id: 7, state: "pending", replay: true });
    expect(result.kind).toBe("drop");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("drop replayed DM"));
  });

  it("keeps the plain duplicate line for a retransmit inside 24 h", () => {
    const { result, log } = probe({ id: 7, state: "dispatched", replay: false });
    expect(result.kind).toBe("drop");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("drop duplicate inbound"));
  });

  it("logs a replay found at intake as a replayed DM", () => {
    const log = vi.fn();
    const store = {
      intake: vi.fn(() => ({ id: 3, duplicate: true, replay: true })),
    } as unknown as DurabilityStore;
    const out = intakeAndClaimInboundEvent({
      store,
      account: { accountId: "default", config: {} } as never,
      message,
      rawBody: message.text,
      runtime: { log } as never,
      replayOf: undefined,
      redeliverEventId: undefined,
      dedupeKey: "k",
    } as never);
    expect(out.kind).toBe("stop");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("drop replayed DM"));
  });
});
