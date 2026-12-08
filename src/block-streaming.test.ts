import { describe, expect, it } from "vitest";
import { resolveMeshcoreDisableBlockStreaming } from "./block-streaming.js";

describe("resolveMeshcoreDisableBlockStreaming", () => {
  it("leaves the host default when nothing is set", () => {
    expect(resolveMeshcoreDisableBlockStreaming({})).toBeUndefined();
    expect(resolveMeshcoreDisableBlockStreaming(undefined)).toBeUndefined();
  });

  it("reads streaming.block.enabled", () => {
    expect(resolveMeshcoreDisableBlockStreaming({ streaming: { block: { enabled: false } } })).toBe(true);
    expect(resolveMeshcoreDisableBlockStreaming({ streaming: { block: { enabled: true } } })).toBe(false);
  });

  it("falls back to the legacy blockStreaming key", () => {
    expect(resolveMeshcoreDisableBlockStreaming({ blockStreaming: false })).toBe(true);
    expect(resolveMeshcoreDisableBlockStreaming({ blockStreaming: true })).toBe(false);
  });

  it("lets streaming.block.enabled win over the legacy key", () => {
    expect(
      resolveMeshcoreDisableBlockStreaming({ blockStreaming: true, streaming: { block: { enabled: false } } }),
    ).toBe(true);
  });
});
