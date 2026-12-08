import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleMeshcoreInbound } from "./inbound.js";
import { meshcoreDedupeKey, openDurabilityStore } from "./durability.js";
import { clearMeshcoreRuntime, getMeshcoreRuntime, setMeshcoreRuntime } from "./runtime.js";
import { resetNodeStatusStateForTests, setNodeStatusPathForTests } from "./node-status.js";
import type { CoreConfig, MeshcoreInboundMessage, ResolvedMeshcoreAccount } from "./types.js";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import { resolveInboundSessionEnvelopeContextAsync } from "openclaw/plugin-sdk/channel-inbound";
import { createDmIdentityEvidence } from "./dm-identity.js";
import { DM_REPLAY_DEAD_LETTER_REASON } from "./dm-replay-guard.js";
import { hexToBytes } from "./protocol.js";
import { clearSendRateLimitState } from "./rate-limit.js";
import { resetPairingRequestBudgetForTests } from "./pairing-budget.js";

vi.mock("openclaw/plugin-sdk/routing", () => ({
  resolveAgentRoute: vi.fn(({ peer }) => ({
    agentId: "meshcore",
    sessionKey: `meshcore:${peer?.kind === "group" ? "channel:0" : peer?.id ?? "unknown"}`,
    accountId: "default",
  })),
}));

vi.mock("./repeater-ops.js", () => ({
  runRepeaterOpsCommand: vi.fn(async () => "ops reply"),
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

const readAllowFromStoreMock = vi.fn(async () => []);
const upsertPairingRequestMock = vi.fn(async () => ({ code: "CODE", created: true }));

function createRuntime() {
  return {
    channel: {
      pairing: {
        readAllowFromStore: readAllowFromStoreMock,
        upsertPairingRequest: upsertPairingRequestMock,
      },
      commands: { shouldHandleTextCommands: vi.fn(() => false) },
      text: { hasControlCommand: vi.fn(() => false) },
      mentions: {
        buildMentionRegexes: vi.fn(() => []),
        matchesMentionPatterns: vi.fn(() => false),
      },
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
        formatAgentEnvelope: vi.fn(({ body }) => ({ storePath: "/tmp/sessions.json", body })),
        dispatchReplyWithBufferedBlockDispatcher: vi.fn(),
      },
      inbound: { run: vi.fn() },
      session: {
        recordInboundSession: vi.fn(),
        resolveStorePath: vi.fn(() => "/tmp/sessions.json"),
        readSessionUpdatedAt: vi.fn(() => undefined),
      },
      activity: { record: vi.fn() },
    },
    config: { current: () => ({ channels: { meshcore: { host: "192.0.2.10" } } }) },
    logging: {
      getChildLogger: () => ({ info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
      shouldLogVerbose: () => false,
    },
  };
}

function createAccount(): ResolvedMeshcoreAccount {
  return {
    accountId: "default",
    enabled: true,
    configured: true,
    transport: "tcp",
    host: "192.0.2.10",
    port: 5000,
    config: {
      dmPolicy: "allowlist",
      allowFrom: ["!aabbccdd11220000000000000000000000000000000000000000000000000000"],
      groupPolicy: "disabled",
      groupAllowFrom: [],
      channels: [0],
      commandPingAllowFrom: ["!aabbccdd11220000000000000000000000000000000000000000000000000000"],
    },
  } satisfies ResolvedMeshcoreAccount;
}

function createMessage(text = "!ping", timestamp = Date.now()): MeshcoreInboundMessage {
  return {
    messageId: "mc-dm-!aabbccdd11220000000000000000000000000000000000000000000000000000-1700000000-ping",
    target: "!aabbccdd11220000000000000000000000000000000000000000000000000000",
    senderNodeId: "!aabbccdd11220000000000000000000000000000000000000000000000000000",
    senderName: "TestNode",
    text,
    timestamp,
    isGroup: false,
    meshChannel: 0,
    dmIdentity: {
      status: "unique",
      fullKey: "aabbccdd11220000000000000000000000000000000000000000000000000000",
      nodeId: "!aabbccdd11220000000000000000000000000000000000000000000000000000",
      name: "TestNode",
    },
    dmIdentityEvidence: createDmIdentityEvidence({
      wirePrefix: hexToBytes("aabbccdd1122"),
      fullKey: "aabbccdd11220000000000000000000000000000000000000000000000000000",
    }),
    meshSecurity: { txtType: 0, signedPlain: false, identityBinding: "prefix-only" },
  };
}

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "meshcore-dm-replay-inbound-"));
  dbPath = join(dir, "durability.sqlite");
  setNodeStatusPathForTests(join(dir, "node-status.json"));
  vi.mocked(resolveInboundSessionEnvelopeContextAsync).mockReset().mockResolvedValue({
    storePath: "/tmp/sessions.json",
    envelopeOptions: {},
    previousTimestamp: undefined,
  });
  resetPairingRequestBudgetForTests();
  clearSendRateLimitState();
  setMeshcoreRuntime(createRuntime() as never);
});

afterEach(() => {
  clearMeshcoreRuntime();
  resetNodeStatusStateForTests();
  resetPairingRequestBudgetForTests();
  clearSendRateLimitState();
  rmSync(dir, { recursive: true, force: true });
});


const HOUR = 3_600_000;
const CONFIG = { channels: { meshcore: { host: "192.0.2.10" } } } as CoreConfig;

function keyOf(message: MeshcoreInboundMessage): string {
  return meshcoreDedupeKey({
    senderNodeId: message.senderNodeId,
    timestamp: message.timestamp,
    body: message.text,
  });
}

function logLines(runtime: RuntimeEnv): string[] {
  return vi.mocked(runtime.log!).mock.calls.map((c) => String(c[0]));
}

describe("DM replay guard in the inbound path (#132)", () => {
  it("refuses a DM more than 24 h older than the newest admitted one, with log line and dead-letter row", async () => {
    const store = await openDurabilityStore({ dbPath });
    const runtime = { log: vi.fn(), error: vi.fn() } as unknown as RuntimeEnv;
    const run = getMeshcoreRuntime().channel.inbound.run;

    await handleMeshcoreInbound({
      message: createMessage("hello", Date.now()),
      account: createAccount(),
      config: CONFIG,
      runtime,
      durability: store,
    });
    expect(run).toHaveBeenCalledTimes(1);

    // A DM recorded 25 h ago and sent again: the dedupe window has passed.
    const replayed = createMessage("open the garage", Date.now() - 25 * HOUR);
    await handleMeshcoreInbound({
      message: replayed,
      account: createAccount(),
      config: CONFIG,
      runtime,
      durability: store,
    });
    expect(run).toHaveBeenCalledTimes(1);
    const refusal = logLines(runtime).find((l) => l.includes("dm-replay-refused"));
    expect(refusal).toBeDefined();
    expect(refusal).toContain("clock jumped back");
    expect(store!.findDuplicate("default", keyOf(replayed))?.state).toBe("dead");
    expect(store!.metrics("default").dead).toBe(1);
    store!.close();
  });

  it("records the dead-letter reason dm-replay-stale-timestamp and keeps no body", async () => {
    const store = await openDurabilityStore({ dbPath });
    const deadLetter = vi.spyOn(store!, "deadLetter");
    const intake = vi.spyOn(store!, "intake");
    const runtime = { log: vi.fn(), error: vi.fn() } as unknown as RuntimeEnv;
    await handleMeshcoreInbound({
      message: createMessage("hello", Date.now()),
      account: createAccount(),
      config: CONFIG,
      runtime,
      durability: store,
    });
    intake.mockClear();
    await handleMeshcoreInbound({
      message: createMessage("secret text", Date.now() - 48 * HOUR),
      account: createAccount(),
      config: CONFIG,
      runtime,
      durability: store,
    });
    expect(intake).toHaveBeenCalledTimes(1);
    expect(intake.mock.calls[0]![0]).toMatchObject({ body: "", rawJson: "{}" });
    expect(deadLetter).toHaveBeenCalledWith("default", expect.any(Number), DM_REPLAY_DEAD_LETTER_REASON);
    store!.close();
  });

  it("refuses a replayed native command (no reply goes on air)", async () => {
    const store = await openDurabilityStore({ dbPath });
    const sendReply = vi.fn(async () => undefined);
    const runtime = { log: vi.fn(), error: vi.fn() } as unknown as RuntimeEnv;
    await handleMeshcoreInbound({
      message: createMessage("!ping", Date.now()),
      account: createAccount(),
      config: CONFIG,
      runtime,
      sendReply,
      durability: store,
    });
    expect(sendReply).toHaveBeenCalledTimes(1);
    await handleMeshcoreInbound({
      message: createMessage("!ping", Date.now() - 30 * HOUR),
      account: createAccount(),
      config: CONFIG,
      runtime,
      sendReply,
      durability: store,
    });
    expect(sendReply).toHaveBeenCalledTimes(1);
    store!.close();
  });

  it("refuses without a durability store too (log line only)", async () => {
    const runtime = { log: vi.fn(), error: vi.fn() } as unknown as RuntimeEnv;
    const run = getMeshcoreRuntime().channel.inbound.run;
    await handleMeshcoreInbound({
      message: createMessage("hello", Date.now()),
      account: createAccount(),
      config: CONFIG,
      runtime,
    });
    await handleMeshcoreInbound({
      message: createMessage("again", Date.now() - 30 * HOUR),
      account: createAccount(),
      config: CONFIG,
      runtime,
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(logLines(runtime).some((l) => l.includes("dm-replay-refused"))).toBe(true);
  });

  it("admits the contact again as soon as its clock is set correctly", async () => {
    const runtime = { log: vi.fn(), error: vi.fn() } as unknown as RuntimeEnv;
    const run = getMeshcoreRuntime().channel.inbound.run;
    await handleMeshcoreInbound({
      message: createMessage("one", Date.now()), account: createAccount(), config: CONFIG, runtime,
    });
    // Rebooted node, clock back at the firmware default (15 May 2024).
    await handleMeshcoreInbound({
      message: createMessage("two", 1_715_770_351_000), account: createAccount(), config: CONFIG, runtime,
    });
    await handleMeshcoreInbound({
      message: createMessage("three", Date.now()), account: createAccount(), config: CONFIG, runtime,
    });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("a forged far-future timestamp does not lock the real contact out", async () => {
    const runtime = { log: vi.fn(), error: vi.fn() } as unknown as RuntimeEnv;
    const run = getMeshcoreRuntime().channel.inbound.run;
    await handleMeshcoreInbound({
      message: createMessage("forged", Date.UTC(2100, 0, 1)), account: createAccount(), config: CONFIG, runtime,
    });
    await handleMeshcoreInbound({
      message: createMessage("real", Date.now()), account: createAccount(), config: CONFIG, runtime,
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(logLines(runtime).some((l) => l.includes("dm-replay-refused"))).toBe(false);
  });

  it("does not refuse the plugin's own durability replay after a restart", async () => {
    const store = await openDurabilityStore({ dbPath });
    const runtime = { log: vi.fn(), error: vi.fn() } as unknown as RuntimeEnv;
    const run = getMeshcoreRuntime().channel.inbound.run;
    // The contact's newest admitted DM is now.
    await handleMeshcoreInbound({
      message: createMessage("newest", Date.now()), account: createAccount(), config: CONFIG, runtime,
      durability: store,
    });
    expect(run).toHaveBeenCalledTimes(1);
    // A pending row whose sender timestamp is far behind that mark (for
    // example a sender with a slow clock), left over from before a restart.
    const old = createMessage("pending before restart", Date.now() - 40 * HOUR);
    const intake = store!.intake({
      accountId: "default",
      dedupeKey: keyOf(old),
      kind: "direct",
      peerId: old.senderNodeId,
      senderTs: old.timestamp,
      body: old.text,
      rawJson: JSON.stringify(old),
    });
    expect(store!.claimNext("default", 3, 30_000)?.id).toBe(intake.id);
    vi.mocked(run).mockImplementationOnce(async (args: any) => {
      args.adapter.onFinalize({ dispatched: true, admission: { kind: "dispatch" } });
    });
    await handleMeshcoreInbound({
      message: old, account: createAccount(), config: CONFIG, runtime,
      durability: store,
      replayOf: intake.id,
      replayReceivedAt: Date.now(),
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(store!.findDuplicate("default", keyOf(old))?.state).toBe("dispatched");
    expect(logLines(runtime).some((l) => l.includes("dm-replay-refused"))).toBe(false);
    store!.close();
  });

  it("leaves a mesh retransmit of an admitted DM to the dedupe probe", async () => {
    const store = await openDurabilityStore({ dbPath });
    const runtime = { log: vi.fn(), error: vi.fn() } as unknown as RuntimeEnv;
    const sent = createMessage("hello", Date.now() - 2 * HOUR);
    vi.mocked(getMeshcoreRuntime().channel.inbound.run).mockImplementation(async (args: any) => {
      args.adapter.onFinalize({ dispatched: true, admission: { kind: "dispatch" } });
    });
    await handleMeshcoreInbound({
      message: createMessage("newer", Date.now()), account: createAccount(), config: CONFIG, runtime,
      durability: store,
    });
    await handleMeshcoreInbound({
      message: sent, account: createAccount(), config: CONFIG, runtime, durability: store,
    });
    await handleMeshcoreInbound({
      message: sent, account: createAccount(), config: CONFIG, runtime, durability: store,
    });
    expect(logLines(runtime).some((l) => l.includes("dm-replay-refused"))).toBe(false);
    expect(logLines(runtime).some((l) => l.includes("drop duplicate inbound"))).toBe(true);
    store!.close();
  });
});
