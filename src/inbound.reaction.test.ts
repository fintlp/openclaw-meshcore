import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finalizeInboundContext } from "openclaw/plugin-sdk/reply-runtime";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import { resolveMeshcoreAccount } from "./accounts.js";
import { resolveCommandAuthorization } from "openclaw/plugin-sdk/command-auth-native";
import { createOpenClawCodingTools } from "openclaw/plugin-sdk/agent-harness";
import { handleMeshcoreInbound } from "./inbound.js";
import { meshcoreDedupeKey, openDurabilityStore } from "./durability.js";
import {
  resetNodeStatusStateForTests,
  setNodeStatusPathForTests,
  writeNodeStatusSnapshot,
} from "./node-status.js";
import { clearMeshcoreRuntime, getMeshcoreRuntime, setMeshcoreRuntime } from "./runtime.js";
import type { CoreConfig, MeshcoreGroupConfig, MeshcoreInboundMessage, ResolvedMeshcoreAccount } from "./types.js";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hexToBytes } from "./protocol.js";
import { createDmIdentityEvidence } from "./dm-identity.js";
import { resetPairingRequestBudgetForTests } from "./pairing-budget.js";
import { clearSendRateLimitState } from "./rate-limit.js";
import { chunkTextWithNumbering } from "./send.js";

const { enqueueSystemEventMock } = vi.hoisted(() => ({ enqueueSystemEventMock: vi.fn(() => true) }));
vi.mock("openclaw/plugin-sdk/system-event-runtime", () => ({ enqueueSystemEvent: enqueueSystemEventMock }));

vi.mock("openclaw/plugin-sdk/routing", () => ({
  resolveAgentRoute: vi.fn(({ peer }) => ({
    agentId: "meshcore",
    sessionKey: `meshcore:${peer?.kind === "group" ? "channel:0" : peer?.id ?? "unknown"}`,
    accountId: "default",
  })),
}));

const { runRepeaterOpsCommandMock } = vi.hoisted(() => ({
  runRepeaterOpsCommandMock: vi.fn(async () => "ops reply"),
}));

vi.mock("./repeater-ops.js", () => ({
  runRepeaterOpsCommand: runRepeaterOpsCommandMock,
}));

vi.mock("openclaw/plugin-sdk/channel-inbound", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/channel-inbound")>();
  return {
    ...actual,
    resolveInboundSessionEnvelopeContextAsync: vi.fn(async () => ({
      storePath: "/tmp/sessions.json",
      envelopeOptions: {},
      previousTimestamp: undefined,
    })),
    createChannelInboundEnvelopeBuilderAsync: vi.fn(async () =>
      vi.fn(({ body }) => body),
    ),
  };
});

const {
  buildMentionRegexesMock,
  hasControlCommandMock,
  matchesMentionPatternsMock,
  readAllowFromStoreMock,
  upsertPairingRequestMock,
} = vi.hoisted(() => ({
  buildMentionRegexesMock: vi.fn(() => []),
  hasControlCommandMock: vi.fn(() => false),
  matchesMentionPatternsMock: vi.fn(() => false),
  readAllowFromStoreMock: vi.fn(async () => []),
  upsertPairingRequestMock: vi.fn(async () => ({ code: "CODE", created: true })),
}));

function createRuntimeEnv(): RuntimeEnv {
  return {
    log: vi.fn(),
    error: vi.fn(),
  } as unknown as RuntimeEnv;
}

function createAccount(overrides?: Partial<ResolvedMeshcoreAccount>): ResolvedMeshcoreAccount {
  return {
    accountId: "default",
    enabled: true,
    configured: true,
    transport: "tcp",
    host: "192.0.2.10",
    port: 5000,
    config: {
      dmPolicy: "pairing",
      allowFrom: [],
      groupPolicy: "disabled",
      groupAllowFrom: [],
      channels: [0],
    },
    ...overrides,
  } satisfies ResolvedMeshcoreAccount;
}

const TEST_NODE_ID = '!aabbccdd11220000000000000000000000000000000000000000000000000000';
function createMessage(overrides?: Partial<MeshcoreInboundMessage>): MeshcoreInboundMessage {
  const senderNodeId = overrides?.senderNodeId ?? TEST_NODE_ID;
  const fullKey = senderNodeId.startsWith("!") ? senderNodeId.slice(1) : "";
  const canonical = /^[0-9a-f]{64}$/.test(fullKey);
  return {
    messageId: "mc-dm-" + senderNodeId + "-1700000000-hello",
    target: senderNodeId,
    senderNodeId,
    senderName: "TestNode",
    text: "hello",
    timestamp: Date.now(),
    isGroup: false,
    meshChannel: 0,
    ...(canonical
      ? {
          dmIdentity: {
            status: "unique" as const,
            fullKey,
            nodeId: senderNodeId,
            name: "TestNode",
          },
          dmIdentityEvidence: createDmIdentityEvidence({
            wirePrefix: hexToBytes(fullKey.slice(0, 12)),
            fullKey,
          }),
        }
      : {}),
    meshSecurity: {
      txtType: 0,
      signedPlain: false,
      identityBinding: "prefix-only",
    },
    ...overrides,
  };
}

function createBaseRuntime() {
  return {
    channel: {
      pairing: {
        readAllowFromStore: readAllowFromStoreMock,
        upsertPairingRequest: upsertPairingRequestMock,
      },
      commands: {
        shouldHandleTextCommands: shouldHandleTextCommandsMock,
      },
      text: {
        hasControlCommand: hasControlCommandMock,
      },
      mentions: {
        buildMentionRegexes: buildMentionRegexesMock,
        matchesMentionPatterns: matchesMentionPatternsMock,
      },
    },
    config: {
      current: () => ({ channels: { meshcore: { host: "192.0.2.10" } } }),
    },
    logging: {
      getChildLogger: () => ({
        info: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      }),
      shouldLogVerbose: () => false,
    },
    channel2: {},
  };
}

const shouldHandleTextCommandsMock = vi.fn(() => false);

function makeNodeStatusPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "meshcore-inbound-status-"));
  return join(dir, "node-status.json");
}

function makeRuntimeWithDispatch(inboundRunMock = vi.fn(async () => ({ dispatched: true }))) {
  return {
    ...createBaseRuntime(),
    channel: {
      ...createBaseRuntime().channel,
      routing: {
        resolveAgentRoute: vi.fn(() => ({
          agentId: "meshcore",
          sessionKey: "meshcore:!aabbccdd11220000000000000000000000000000000000000000000000000000",
          accountId: "default",
        })),
      },
      reply: {
        finalizeInboundContext: vi.fn((ctx) => ctx),
        resolveEnvelopeFormatOptions: vi.fn(() => ({})),
        formatAgentEnvelope: vi.fn(({ body }) => ({
          storePath: "/tmp/sessions.json",
          body,
        })),
        dispatchReplyWithBufferedBlockDispatcher: vi.fn(),
      },
      inbound: {
        run: inboundRunMock,
      },
      session: {
        recordInboundSession: vi.fn(),
        resolveStorePath: vi.fn(() => "/tmp/sessions.json"),
        readSessionUpdatedAt: vi.fn(() => undefined),
      },
      activity: {
        record: vi.fn(),
      },
    },
  };
}

describe("meshcore inbound reactions (port of meshtastic #95)", () => {
  let nodeStatusPath: string;
  const ALLOWED = {
    dmPolicy: "allowlist" as const,
    allowFrom: [TEST_NODE_ID],
    groupPolicy: "disabled" as const,
    groupAllowFrom: [],
    channels: [0],
  };

  beforeEach(() => {
    nodeStatusPath = makeNodeStatusPath();
    setNodeStatusPathForTests(nodeStatusPath);
    enqueueSystemEventMock.mockClear().mockReturnValue(true);
    readAllowFromStoreMock.mockReset().mockResolvedValue([]);
    upsertPairingRequestMock.mockReset().mockResolvedValue({ code: "CODE", created: true });
    shouldHandleTextCommandsMock.mockReset().mockReturnValue(false);
    hasControlCommandMock.mockReset().mockReturnValue(false);
    resetPairingRequestBudgetForTests();
    clearSendRateLimitState();
  });

  afterEach(() => {
    clearMeshcoreRuntime();
    resetNodeStatusStateForTests();
    resetPairingRequestBudgetForTests();
    clearSendRateLimitState();
  });

  it("queues an admitted MeshCore One DM reaction as a system event, no turn", async () => {
    const inboundRunMock = vi.fn(async () => ({ dispatched: true }));
    setMeshcoreRuntime(makeRuntimeWithDispatch(inboundRunMock) as never);
    const sendReply = vi.fn(async () => undefined);
    const runtime = createRuntimeEnv();
    await handleMeshcoreInbound({
      message: createMessage({ text: "\u{1F44D}\nb45pc4ek" }),
      account: createAccount({ config: ALLOWED }),
      config: { channels: { meshcore: { host: "192.0.2.10" } } } as CoreConfig,
      runtime,
      sendReply,
    });
    expect(inboundRunMock).not.toHaveBeenCalled();
    expect(sendReply).not.toHaveBeenCalled();
    expect(enqueueSystemEventMock).toHaveBeenCalledTimes(1);
    const [text, opts] = enqueueSystemEventMock.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(text).toBe(
      "MeshCore reaction: \u{1F44D} from !aabbccdd1122 on msg hash b45pc4ek. A reaction, not a message: no reply is expected.",
    );
    expect(opts.sessionKey).toBe(`meshcore:${TEST_NODE_ID}`);
    expect(opts.replace).toBe(true);
  });

  it("queues a meshcore-open compact reaction without naming an emoji", async () => {
    setMeshcoreRuntime(makeRuntimeWithDispatch() as never);
    await handleMeshcoreInbound({
      message: createMessage({ text: "r:1a2b:05" }),
      account: createAccount({ config: ALLOWED }),
      config: { channels: { meshcore: { host: "192.0.2.10" } } } as CoreConfig,
      runtime: createRuntimeEnv(),
      sendReply: vi.fn(async () => undefined),
    });
    expect(String(enqueueSystemEventMock.mock.calls[0]![0])).toContain("an emoji from !aabbccdd1122 on msg hash 1a2b.");
  });

  it("an unpaired sender's reaction gets no pairing challenge and no event", async () => {
    setMeshcoreRuntime(createBaseRuntime() as never);
    const sendReply = vi.fn(async () => undefined);
    await handleMeshcoreInbound({
      message: createMessage({ text: "\u{1F44D}\nb45pc4ek" }),
      account: createAccount(),
      config: { channels: { meshcore: { host: "192.0.2.10" } } } as CoreConfig,
      runtime: createRuntimeEnv(),
      sendReply,
    });
    expect(upsertPairingRequestMock).not.toHaveBeenCalled();
    expect(sendReply).not.toHaveBeenCalled();
    expect(enqueueSystemEventMock).not.toHaveBeenCalled();
  });

  it("drops an admitted group reaction instead of logging or dispatching it", async () => {
    setMeshcoreRuntime(createBaseRuntime() as never);
    const onAdmittedGroup = vi.fn();
    await handleMeshcoreInbound({
      message: createMessage({
        isGroup: true,
        target: "channel:0",
        senderNodeId: "channel:0",
        text: "Alpha: @[Bob]\u2764\uFE0F\nb45pc4ek",
      }),
      account: createAccount({
        config: { ...ALLOWED, groupPolicy: "allowlist", groups: { "channel:0": { requireMention: false } } },
      }),
      config: { channels: { meshcore: { host: "192.0.2.10" } } } as CoreConfig,
      runtime: createRuntimeEnv(),
      sendReply: vi.fn(async () => undefined),
      onAdmittedGroup,
    });
    expect(onAdmittedGroup).not.toHaveBeenCalled();
    expect(enqueueSystemEventMock).not.toHaveBeenCalled();
  });

  it("ordinary text that starts with an emoji is still a message", async () => {
    const inboundRunMock = vi.fn(async () => ({ dispatched: true }));
    setMeshcoreRuntime(makeRuntimeWithDispatch(inboundRunMock) as never);
    await handleMeshcoreInbound({
      message: createMessage({ text: "\u{1F44D} thanks" }),
      account: createAccount({ config: ALLOWED }),
      config: { channels: { meshcore: { host: "192.0.2.10" } } } as CoreConfig,
      runtime: createRuntimeEnv(),
      sendReply: vi.fn(async () => undefined),
    });
    expect(enqueueSystemEventMock).not.toHaveBeenCalled();
    expect(inboundRunMock).toHaveBeenCalledTimes(1);
  });
});
