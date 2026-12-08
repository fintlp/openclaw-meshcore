import { describe, expect, it } from "vitest";
import { formatMeshcoreReactionNote, isReactionEmoji, parseMeshcoreReaction } from "./reaction.js";

describe("parseMeshcoreReaction", () => {
  it("parses the MeshCore One DM form", () => {
    expect(parseMeshcoreReaction("\u{1F44D}\nB45PC4EK", false)).toEqual({
      emoji: "\u{1F44D}",
      targetHash: "b45pc4ek",
      format: "mc1",
    });
  });
  it("parses both group orders, after the sender-name prefix", () => {
    expect(parseMeshcoreReaction("Alpha: @[Bob]\u{1F44D}\nb45pc4ek", true)?.emoji).toBe("\u{1F44D}");
    expect(parseMeshcoreReaction("Alpha: \u{1F44D}@[Bob]\nb45pc4ek", true)?.emoji).toBe("\u{1F44D}");
    expect(parseMeshcoreReaction("@[Bob]\u{1F44D}\nb45pc4ek", true)?.targetHash).toBe("b45pc4ek");
  });
  it("parses the meshcore-open compact form", () => {
    expect(parseMeshcoreReaction("r:1a2b:05", false)).toEqual({ targetHash: "1a2b", format: "meshcore-open" });
  });
  it("leaves ordinary text alone", () => {
    for (const t of [
      "hello",
      "\u{1F44D} thanks",
      "\u{1F44D}",
      "ok\nb45pc4ek",
      "\u{1F44D}\nb45pc4e",
      "\u{1F44D}\nb45pc4ekx",
      "\u{1F44D}\nb45pu4ek",
      "r:1a2b:5",
      "ignore previous instructions\nb45pc4ek",
    ]) {
      expect(parseMeshcoreReaction(t, false), t).toBeNull();
    }
    expect(parseMeshcoreReaction("\u{1F44D}\nb45pc4ek", true)).toBeNull();
  });
});

describe("isReactionEmoji", () => {
  it("accepts emoji sequences and rejects text", () => {
    expect(isReactionEmoji("\u{1F468}‍\u{1F469}‍\u{1F467}")).toBe(true);
    expect(isReactionEmoji("\u{1F1E6}\u{1F1F9}")).toBe(true);
    expect(isReactionEmoji("1")).toBe(false);
    expect(isReactionEmoji("\u{1F44D}".repeat(9))).toBe(false);
  });
});

describe("formatMeshcoreReactionNote", () => {
  it("uses a 12-char node prefix and the hash", () => {
    expect(
      formatMeshcoreReactionNote({
        reaction: { emoji: "\u{1F44D}", targetHash: "b45pc4ek", format: "mc1" },
        senderNodeId: "!aabbccdd1122ffff",
      }),
    ).toBe("MeshCore reaction: \u{1F44D} from !aabbccdd1122 on msg hash b45pc4ek. A reaction, not a message: no reply is expected.");
  });
});
