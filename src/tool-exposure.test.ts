import { describe, expect, it } from "vitest";
import { meshcorePlugin } from "./channel.js";
import {
  agentToolsFor,
  collectToolExposureFindings,
  exposedReachTools,
  exposedRiskyTools,
  MESH_AGENT_DENY,
  REACH_TOOLS,
  RISKY_TOOLS,
} from "./tool-exposure.js";

const SAFE_DENY = ["exec", "process", "code_execution", "write", "edit", "apply_patch"];
const MESH_DENY = [...MESH_AGENT_DENY];

describe("exposedRiskyTools (#81)", () => {
  it("treats no policy at all as full exposure", () => {
    expect(exposedRiskyTools({})).toEqual([...RISKY_TOOLS]);
  });

  it("accepts the documented deny list", () => {
    expect(exposedRiskyTools({ agentTools: { deny: SAFE_DENY } })).toEqual([]);
  });

  it("accepts group:runtime plus group:fs and a wildcard deny", () => {
    expect(exposedRiskyTools({ agentTools: { deny: ["group:runtime", "group:fs"] } })).toEqual([]);
    expect(exposedRiskyTools({ globalTools: { deny: ["*"] } })).toEqual([]);
  });

  it("knows that messaging and minimal profiles carry no runtime or write tools", () => {
    expect(exposedRiskyTools({ agentTools: { profile: "messaging" } })).toEqual([]);
    expect(exposedRiskyTools({ globalTools: { profile: "minimal" } })).toEqual([]);
    expect(exposedRiskyTools({ agentTools: { profile: "coding" } })).toEqual([...RISKY_TOOLS]);
  });

  it("lets an agent profile override a safe global profile", () => {
    expect(
      exposedRiskyTools({ globalTools: { profile: "messaging" }, agentTools: { profile: "full" } }),
    ).toEqual([...RISKY_TOOLS]);
  });

  it("sees tools re-added through alsoAllow", () => {
    expect(
      exposedRiskyTools({ agentTools: { profile: "messaging", alsoAllow: ["exec"] } }),
    ).toEqual(["exec"]);
  });

  it("reads explicit allow lists", () => {
    expect(exposedRiskyTools({ agentTools: { allow: ["read", "message"] } })).toEqual([]);
    expect(exposedRiskyTools({ agentTools: { allow: ["group:fs"] } })).toEqual([
      "write",
      "edit",
      "apply_patch",
    ]);
  });

  it("applies a group baseline as a further restriction", () => {
    expect(exposedRiskyTools({ groupTools: { deny: SAFE_DENY } })).toEqual([]);
    expect(exposedRiskyTools({ groupTools: { allow: ["message"] } })).toEqual([]);
    expect(exposedRiskyTools({ groupTools: { deny: ["exec"] } })).toEqual(
      RISKY_TOOLS.filter((t) => t !== "exec"),
    );
  });
});

describe("collectToolExposureFindings", () => {
  const base = { channel: "meshcore", accountId: "default", sessionGroups: [] };

  it("warns for psk-grade DMs routed to an unrestricted agent", () => {
    const findings = collectToolExposureFindings({
      ...base,
      cfg: { agents: { list: [{ id: "main" }] } } as never,
      dmPolicy: "pairing",
      dmVerified: false,
    });
    expect(findings.map((f) => f.checkId)).toEqual([
      "channels.meshcore.default.dm_agent_tools",
      "channels.meshcore.default.dm_agent_reach",
    ]);
    expect(findings[0]!.severity).toBe("warn");
    expect(findings[0]!.detail).toContain('agent "main"');
    expect(findings[0]!.detail).toContain("exec");
    expect(findings[1]!.detail).toContain("message");
  });

  it("drops to info when DMs require verified keys", () => {
    const findings = collectToolExposureFindings({
      ...base,
      cfg: { agents: { list: [{ id: "main" }] } } as never,
      dmPolicy: "pairing",
      dmVerified: true,
    });
    expect(findings[0]!.severity).toBe("info");
  });

  it("is quiet for a restricted agent and for disabled DMs", () => {
    expect(
      collectToolExposureFindings({
        ...base,
        cfg: { agents: { list: [{ id: "main", tools: { deny: MESH_DENY } }] } } as never,
        dmPolicy: "pairing",
        dmVerified: false,
      }),
    ).toEqual([]);
    expect(
      collectToolExposureFindings({
        ...base,
        cfg: { agents: { list: [{ id: "main" }] } } as never,
        dmPolicy: "disabled",
        dmVerified: false,
      }),
    ).toEqual([]);
  });

  it("flags a session-mode group without a tools baseline, not one with it", () => {
    const findings = collectToolExposureFindings({
      ...base,
      cfg: { agents: { list: [{ id: "main", tools: { deny: MESH_DENY } }] }, tools: {} } as never,
      dmPolicy: "disabled",
      dmVerified: false,
      sessionGroups: [
        { key: "channel:0", tools: { deny: MESH_DENY } },
        { key: "channel:1" },
      ],
    });
    // The agent denies everything, so neither group is exposed.
    expect(findings).toEqual([]);
    const open = collectToolExposureFindings({
      ...base,
      cfg: { agents: { list: [{ id: "main" }] } } as never,
      dmPolicy: "disabled",
      dmVerified: false,
      sessionGroups: [
        { key: "channel:0", tools: { deny: MESH_DENY } },
        { key: "channel:1" },
      ],
    });
    expect(open.map((f) => f.checkId)).toEqual([
      "channels.meshcore.default.group_agent_tools.channel:1",
      "channels.meshcore.default.group_agent_reach.channel:1",
    ]);
  });
});

describe("security adapter wiring", () => {
  it("only reports groups in session mode", async () => {
    const collect = meshcorePlugin.security?.collectAuditFindings;
    expect(collect).toBeTypeOf("function");
    const cfg = { agents: { list: [{ id: "main", tools: { deny: MESH_DENY } }] } };
    const account = (config: Record<string, unknown>) => ({ accountId: "default", config }) as never;
    const ctx = (config: Record<string, unknown>) =>
      ({ cfg, account: account(config), sourceConfig: cfg, orderedAccountIds: ["default"], hasExplicitAccountPath: false }) as never;
    expect(await collect!(ctx({ groupPolicy: "allowlist", groups: { "channel:0": {} } }))).toEqual([]);
    const unrestricted = { agents: { list: [{ id: "main" }] } };
    const findings = await collect!({
      cfg: unrestricted,
      account: account({ dmPolicy: "disabled", groupPolicy: "allowlist", groupMonitorMode: "session", groups: { "channel:0": {} } }),
      sourceConfig: unrestricted,
      orderedAccountIds: ["default"],
      hasExplicitAccountPath: false,
    } as never);
    expect(findings.map((f) => f.checkId)).toEqual([
      "channels.meshcore.default.group_agent_tools.channel:0",
      "channels.meshcore.default.group_agent_reach.channel:0",
    ]);
  });
});

describe("exposedReachTools", () => {
  it("treats no policy and the full profile as full reach", () => {
    expect(exposedReachTools({})).toEqual([...REACH_TOOLS]);
    expect(exposedReachTools({ agentTools: { profile: "full" } })).toEqual([...REACH_TOOLS]);
  });

  it("knows that the messaging profile can send on other channels and into other sessions", () => {
    expect(exposedReachTools({ agentTools: { profile: "messaging" } })).toEqual([
      "message",
      "sessions_send",
      "sessions_spawn",
      "conversations_send",
      "conversations_turn",
      "sessions",
      "sessions_list",
      "sessions_history",
      "sessions_search",
      "conversations_list",
      "subagents",
    ]);
    expect(exposedRiskyTools({ agentTools: { profile: "messaging" } })).toEqual([]);
  });

  it("finds nothing for the minimal profile or the documented deny list", () => {
    expect(exposedReachTools({ agentTools: { profile: "minimal" } })).toEqual([]);
    expect(exposedReachTools({ agentTools: { deny: MESH_DENY } })).toEqual([]);
    expect(exposedRiskyTools({ agentTools: { deny: MESH_DENY } })).toEqual([]);
  });

  it("reads the session read tools and read itself as reach", () => {
    expect(exposedReachTools({ agentTools: { profile: "coding" } })).toEqual(
      REACH_TOOLS.filter((t) => !["message", "nodes", "computer", "browser"].includes(t)),
    );
    expect(exposedReachTools({ agentTools: { profile: "full", deny: ["group:fs", "ls", "group:sessions", "sessions_create"] } })).toEqual([
      "message",
      "nodes",
      "computer",
      "browser",
    ]);
  });

  it("expands group:openclaw, so a deny of it covers every reach tool but read, and code_execution", () => {
    expect(exposedReachTools({ agentTools: { deny: ["group:openclaw"] } })).toEqual(["read"]);
    expect(exposedRiskyTools({ agentTools: { deny: ["group:openclaw"] } })).toEqual([
      "exec",
      "process",
      "write",
      "edit",
      "apply_patch",
    ]);
  });
});

describe("agentToolsFor", () => {
  it("reads agents.entries, the form current hosts use, before agents.list", () => {
    const tools = { deny: ["exec"] };
    expect(agentToolsFor({ agents: { entries: { mesh: { tools } } } } as never, "mesh")).toBe(tools);
    expect(agentToolsFor({ agents: { list: [{ id: "mesh", tools }] } } as never, "mesh")).toBe(tools);
    expect(agentToolsFor({ agents: { entries: { other: {} } } } as never, "mesh")).toBeUndefined();
  });

  it("no longer misses an agent in agents.entries that re-adds exec", () => {
    const cfg = {
      tools: { profile: "messaging" },
      agents: { entries: { main: {}, mesh: { tools: { alsoAllow: ["exec"] } } } },
      bindings: [{ agentId: "mesh", match: { channel: "meshcore", accountId: "*" } }],
    };
    const findings = collectToolExposureFindings({
      channel: "meshcore",
      cfg: cfg as never,
      accountId: "default",
      dmPolicy: "pairing",
      dmVerified: false,
      sessionGroups: [],
    });
    expect(findings[0]!.checkId).toBe("channels.meshcore.default.dm_agent_tools");
    expect(findings[0]!.detail).toContain('agent "mesh"');
    expect(findings[0]!.detail).toContain("exec");
  });

  it("no longer warns about an agent in agents.entries that denies everything", () => {
    const cfg = {
      agents: { entries: { main: {}, mesh: { tools: { profile: "minimal" } } } },
      bindings: [{ agentId: "mesh", match: { channel: "meshcore", accountId: "*" } }],
    };
    expect(
      collectToolExposureFindings({
        channel: "meshcore",
        cfg: cfg as never,
        accountId: "default",
        dmPolicy: "pairing",
        dmVerified: false,
        sessionGroups: [],
      }),
    ).toEqual([]);
  });
});

describe("tier setup: guest agent plus owner nodes bound by peer", () => {
  const tiers = (mainTools?: unknown) => ({
    agents: {
      entries: {
        main: mainTools ? { tools: mainTools } : {},
        guest: { tools: { deny: ["*"] }, skills: [] },
      },
    },
    bindings: [
      { agentId: "main", match: { channel: "meshcore", accountId: "*", peer: { kind: "direct", id: "a1b2c3d4e5f6" } } },
      { agentId: "guest", match: { channel: "meshcore", accountId: "*" } },
    ],
  });
  const run = (cfg: unknown) =>
    collectToolExposureFindings({
      channel: "meshcore",
      cfg: cfg as never,
      accountId: "default",
      dmPolicy: "pairing",
      dmVerified: false,
      sessionGroups: [],
    });

  it("treats a guest agent with deny * as closed and reports the peer-bound owner node", () => {
    const findings = run(tiers());
    expect(findings.map((f) => f.checkId)).toEqual([
      "channels.meshcore.default.dm_agent_tools.peer.a1b2c3d4e5f6",
      "channels.meshcore.default.dm_agent_reach.peer.a1b2c3d4e5f6",
    ]);
    expect(findings[0]!.detail).toContain('direct messages from a1b2c3d4e5f6 (peer binding) to agent "main"');
  });

  it("is quiet when the guest agent is closed and the peer-bound agent is restricted", () => {
    expect(run(tiers({ profile: "minimal" }))).toEqual([]);
  });
});
