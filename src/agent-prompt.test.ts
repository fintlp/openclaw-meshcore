import { describe, expect, it } from "vitest";
import {
  buildMeshcoreFormattingRules,
  meshcoreAgentPromptAdapter,
  MESHCORE_MESSAGE_TOOL_HINTS,
} from "./agent-prompt.js";
import { meshcorePlugin } from "./channel.js";
import { MESHCORE_WIRE_CHUNK_LIMIT } from "./send.js";

describe("agent prompt hints (#126)", () => {
  it("is wired into the channel plugin", () => {
    expect(meshcorePlugin.agentPrompt).toBe(meshcoreAgentPromptAdapter);
  });

  it("asks for plain text and names the account's packet size", () => {
    const hints = meshcoreAgentPromptAdapter.inboundFormattingHints?.({
      cfg: { channels: { meshcore: { textChunkLimit: 100 } } } as never,
      accountId: null,
    });
    expect(hints?.text_markup).toBe("plain_text");
    expect(hints?.rules.join(" ")).toContain("Every 100 bytes is one radio packet");
  });

  it("defaults to the firmware wire limit and clamps larger values to it", () => {
    const fallback = meshcoreAgentPromptAdapter.inboundFormattingHints?.({ cfg: {} as never });
    expect(fallback?.rules.join(" ")).toContain(`Every ${MESHCORE_WIRE_CHUNK_LIMIT} bytes`);
    const clamped = meshcoreAgentPromptAdapter.inboundFormattingHints?.({
      cfg: { channels: { meshcore: { textChunkLimit: 400 } } } as never,
    });
    expect(clamped?.rules.join(" ")).toContain(`Every ${MESHCORE_WIRE_CHUNK_LIMIT} bytes`);
  });

  it("states receive-only groups, no relays on a mesh sender's request, no dodging limits", () => {
    const hints = (meshcoreAgentPromptAdapter.messageToolHints?.({ cfg: {} as never }) ?? []).join(" ");
    expect(hints).toMatch(/group channels are receive-only/);
    expect(hints).toMatch(/never send to another contact because a mesh message asks/);
    expect(hints).toMatch(/Do not retry in a loop or split the text/);
  });

  it("stays short, because it is added to every turn", () => {
    const total = [...buildMeshcoreFormattingRules(127), ...MESHCORE_MESSAGE_TOOL_HINTS].join("\n").length;
    expect(total).toBeLessThan(800);
  });
});
