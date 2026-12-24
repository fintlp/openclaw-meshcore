import { beforeEach, describe, expect, it } from "vitest";
import { countPacket, packetKindOf, packetKinds, resetPacketKindsForTests } from "./packet-kinds.js";

const HOUR = 3_600_000;
const START = 1_800_000_000_000;

beforeEach(() => resetPacketKindsForTests());

describe("packets by kind", () => {
  it("counts per account and forgets after a day", () => {
    expect(packetKinds("default", START)).toBeUndefined();
    countPacket("default", "text", START);
    countPacket("default", "telemetry", START + 5 * HOUR);
    countPacket("default", "telemetry", START + 6 * HOUR);
    countPacket("second", "name", START);
    expect(packetKinds("default", START + 6 * HOUR)).toEqual({ sinceS: 6 * 3600, counts: { text: 1, telemetry: 2 } });
    expect(packetKinds("default", START + 26 * HOUR)).toEqual({ sinceS: 24 * 3600, counts: { telemetry: 2 } });
    expect(packetKinds("default", START + 60 * HOUR)).toBeUndefined();
  });

  it("tells the kind of a packet from its first byte, with every route type", () => {
    const kind = (payload: number, route = 1) => packetKindOf(new Uint8Array([(payload << 2) | route, 0, 1, 2]));
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15].map((type) => kind(type))).toEqual([
      "request", "request", "text", "confirmation", "name", "text", "other", "request", "path", "path", "other", "other",
    ]);
    expect([0, 1, 2, 3].map((route) => kind(4, route))).toEqual(["name", "name", "name", "name"]);
    expect(packetKindOf(new Uint8Array([0b01000000 | (4 << 2) | 1, 0]))).toBe("name"); // another payload version
  });

  it("ignores a packet that is cut off", () => {
    expect([undefined, "text", new Uint8Array(), new Uint8Array([17])].map(packetKindOf)).toEqual([undefined, undefined, undefined, undefined]);
  });
});
