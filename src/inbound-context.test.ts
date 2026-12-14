import { describe, expect, it } from "vitest";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { finalizeInboundContext } from "openclaw/plugin-sdk/reply-runtime";
import { buildMeshcoreInboundContextParams } from "./inbound-context.js";
import type { MeshcoreInboundMessage } from "./types.js";

// Fields the context builder adds on top of the legacy literal. They are new
// keys, never changes to keys the plugin already set.
const BUILDER_ONLY_KEYS = new Set([
  "AgentId",
  "BodyForCommands",
  "ChatId",
  "InboundAccessAuthorized",
  "InboundEventKind",
  // Empty attachment list; mesh messages carry no media.
  "media",
]);

const SENDER = "a1b2c3d4e5f60000000000000000000000000000000000000000000000000000";

function message(overrides: Partial<MeshcoreInboundMessage> = {}): MeshcoreInboundMessage {
  return {
    messageId: "m-1",
    target: SENDER,
    senderNodeId: SENDER,
    senderName: "Test Node",
    text: "hello",
    timestamp: 1_765_000_000_000,
    isGroup: false,
    meshChannel: 0,
    meshSecurity: { kind: "dm" } as never,
    ...overrides,
  };
}

type Case = {
  name: string;
  message: MeshcoreInboundMessage;
  wasMentioned: boolean;
  commandAuthorized: boolean;
  commandInterpretationSuppressed: boolean;
  groupSystemPrompt?: string;
};

// The literal src/inbound.ts passed to finalizeInboundContext before the
// migration, kept here as the reference.
function legacyContext(c: Case, body: string, structured: unknown[]) {
  const m = c.message;
  const peerId = m.isGroup ? m.target : m.senderNodeId;
  const fromLabel = m.isGroup ? m.target : m.senderNodeId;
  return {
    Body: body,
    RawBody: m.text,
    CommandBody: m.text,
    From: m.isGroup ? `meshcore:channel:${m.target}` : `meshcore:${m.senderNodeId}`,
    To: `meshcore:${peerId}`,
    SessionKey: "agent:main:meshcore:direct:x",
    AccountId: "default",
    ChatType: m.isGroup ? "group" : "direct",
    ConversationLabel: fromLabel,
    SenderName: m.senderName ?? m.senderNodeId,
    SenderId: m.senderNodeId,
    GroupSubject: m.isGroup ? m.target : undefined,
    GroupSystemPrompt: m.isGroup ? c.groupSystemPrompt : undefined,
    Provider: "meshcore",
    Surface: "meshcore",
    WasMentioned: m.isGroup ? c.wasMentioned : undefined,
    MessageSid: m.messageId,
    Timestamp: m.timestamp,
    OriginatingChannel: "meshcore",
    OriginatingTo: `meshcore:${peerId}`,
    CommandAuthorized: c.commandAuthorized,
    CommandInterpretationSuppressed:
      m.isGroup || c.commandInterpretationSuppressed ? true : undefined,
    ReplyToId: m.replyToId,
    ChannelStructuredContext: structured,
  };
}

function definedEntries(ctx: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(ctx).filter(([, v]) => v !== undefined));
}

const cases: Case[] = [
  {
    name: "direct message",
    message: message(),
    wasMentioned: false,
    commandAuthorized: false,
    commandInterpretationSuppressed: false,
  },
  {
    name: "direct command from an authorized sender",
    message: message({ text: "/status", replyToId: "m-0" }),
    wasMentioned: false,
    commandAuthorized: true,
    commandInterpretationSuppressed: false,
  },
  {
    name: "direct command with interpretation suppressed",
    message: message({ text: "/status" }),
    wasMentioned: false,
    commandAuthorized: false,
    commandInterpretationSuppressed: true,
  },
  {
    name: "group message with mention and system prompt",
    message: message({ isGroup: true, target: "channel:1", meshChannel: 1, senderName: undefined }),
    wasMentioned: true,
    commandAuthorized: false,
    commandInterpretationSuppressed: false,
    groupSystemPrompt: "Be brief.",
  },
];

describe("meshcore inbound context builder", () => {
  for (const c of cases) {
    it(`matches the legacy finalized context: ${c.name}`, () => {
      const body = `[MeshCore ${c.message.senderNodeId}] ${c.message.text}`;
      const structured = [
        { label: "MeshCore Message Security", source: "meshcore", type: "mesh_security", payload: {} },
      ];
      const legacy = definedEntries(
        finalizeInboundContext(legacyContext(c, body, structured)) as Record<string, unknown>,
      );
      const built = definedEntries(
        buildChannelInboundEventContext(
          buildMeshcoreInboundContextParams({
            message: c.message,
            accountId: "default",
            agentId: "main",
            sessionKey: "agent:main:meshcore:direct:x",
            peerId: c.message.isGroup ? c.message.target : c.message.senderNodeId,
            body,
            rawBody: c.message.text,
            wasMentioned: c.wasMentioned,
            commandAuthorized: c.commandAuthorized,
            commandInterpretationSuppressed: c.commandInterpretationSuppressed,
            groupSystemPrompt: c.groupSystemPrompt,
            channelStructuredContext: structured,
          }),
        ) as Record<string, unknown>,
      );
      for (const [key, value] of Object.entries(legacy)) {
        expect(built[key], key).toEqual(value);
      }
      const added = Object.keys(built).filter((key) => !(key in legacy));
      for (const key of added) {
        expect(BUILDER_ONLY_KEYS.has(key), `unexpected new key ${key}`).toBe(true);
      }
      expect(built.InboundAccessAuthorized).toBe(true);
      expect(built.media ?? []).toEqual([]);
    });
  }
});
