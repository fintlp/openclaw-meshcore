import { describe, expect, it } from "vitest";
import { meshcorePlugin } from "./channel.js";
import { collectToolExposureFindings, exposedRiskyTools, RISKY_TOOLS } from "./tool-exposure.js";

const SAFE_DENY = ["exec", "process", "code_execution", "write", "edit", "apply_patch"];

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
    expect(findings).toHaveLength(1);
    expect(findings[0]!.severity).toBe("warn");
    expect(findings[0]!.detail).toContain('agent "main"');
    expect(findings[0]!.detail).toContain("exec");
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
        cfg: { agents: { list: [{ id: "main", tools: { deny: SAFE_DENY } }] } } as never,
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
      cfg: { agents: { list: [{ id: "main", tools: { deny: SAFE_DENY } }] }, tools: {} } as never,
      dmPolicy: "disabled",
      dmVerified: false,
      sessionGroups: [
        { key: "channel:0", tools: { deny: SAFE_DENY } },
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
        { key: "channel:0", tools: { deny: SAFE_DENY } },
        { key: "channel:1" },
      ],
    });
    expect(open.map((f) => f.checkId)).toEqual([
      "channels.meshcore.default.group_agent_tools.channel:1",
    ]);
  });
});

describe("security adapter wiring", () => {
  it("only reports groups in session mode", async () => {
    const collect = meshcorePlugin.security?.collectAuditFindings;
    expect(collect).toBeTypeOf("function");
    const cfg = { agents: { list: [{ id: "main", tools: { deny: SAFE_DENY } }] } };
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
    expect(findings).toHaveLength(1);
  });
  it("reports MeshCore DMs as info because they are bound to the sender key", async () => {
    const collect = meshcorePlugin.security?.collectAuditFindings;
    const unrestricted = { agents: { list: [{ id: "main" }] } };
    const findings = await collect!({
      cfg: unrestricted,
      account: { accountId: "default", config: { dmPolicy: "pairing" } },
      sourceConfig: unrestricted,
      orderedAccountIds: ["default"],
      hasExplicitAccountPath: false,
    } as never);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.checkId).toBe("channels.meshcore.default.dm_agent_tools");
    expect(findings[0]!.severity).toBe("info");
  });
});
