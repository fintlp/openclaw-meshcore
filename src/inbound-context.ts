import type { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import type { MeshcoreInboundMessage } from "./types.js";

const CHANNEL_ID = "meshcore" as const;

export type MeshcoreInboundContextParams = Parameters<typeof buildChannelInboundEventContext>[0];

/**
 * Facts for `runtime.channel.inbound.buildContext` (the replacement for the
 * deprecated `runtime.channel.reply.finalizeInboundContext`).
 *
 * The resulting context keeps every field the legacy literal produced, with
 * the same values. The builder adds a few host-owned fields on top (ChatId,
 * AgentId, BodyForCommands, InboundEventKind, InboundAccessAuthorized). The
 * equivalence is pinned by inbound-context.test.ts against the real host.
 */
export function buildMeshcoreInboundContextParams(params: {
  message: MeshcoreInboundMessage;
  accountId: string;
  agentId: string;
  sessionKey: string;
  peerId: string;
  /** Envelope-formatted body the agent sees. */
  body: string;
  rawBody: string;
  wasMentioned: boolean;
  commandAuthorized: boolean;
  commandInterpretationSuppressed: boolean;
  groupSystemPrompt?: string;
  channelStructuredContext: unknown[];
}): MeshcoreInboundContextParams {
  const { message } = params;
  const fromLabel = message.isGroup ? message.target : message.senderNodeId;
  const to = `meshcore:${params.peerId}`;
  return {
    channel: CHANNEL_ID,
    accountId: params.accountId,
    provider: CHANNEL_ID,
    surface: CHANNEL_ID,
    messageId: message.messageId,
    timestamp: message.timestamp,
    from: message.isGroup
      ? `meshcore:channel:${message.target}`
      : `meshcore:${message.senderNodeId}`,
    sender: {
      id: message.senderNodeId,
      name: message.senderName ?? message.senderNodeId,
    },
    conversation: {
      kind: message.isGroup ? "group" : "direct",
      id: fromLabel,
      label: fromLabel,
    },
    route: {
      agentId: params.agentId,
      accountId: params.accountId,
      routeSessionKey: params.sessionKey,
    },
    reply: {
      to,
      originatingTo: to,
      replyToId: message.replyToId,
    },
    message: {
      body: params.body,
      rawBody: params.rawBody,
      commandBody: params.rawBody,
    },
    access: {
      commands: { authorized: params.commandAuthorized },
      ...(message.isGroup
        ? { mentions: { canDetectMention: true, wasMentioned: params.wasMentioned } }
        : {}),
    },
    extra: {
      GroupSystemPrompt: message.isGroup ? params.groupSystemPrompt : undefined,
      CommandInterpretationSuppressed:
        message.isGroup || params.commandInterpretationSuppressed ? true : undefined,
      ChannelStructuredContext: params.channelStructuredContext,
    },
  } as MeshcoreInboundContextParams;
}
