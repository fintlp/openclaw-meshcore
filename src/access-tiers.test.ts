import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpenClawCodingTools } from "openclaw/plugin-sdk/agent-harness";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import { expect, it } from "vitest";

// Runs the settings printed in the access tiers recipe through the host's own
// route resolver and tool policy, so the recipe cannot promise more than the
// host does.
const recipe = readFileSync(new URL("../bundled-skills/meshcore-operate/access-tiers.md", import.meta.url), "utf8");
const bindings = JSON.parse(recipe.split("```json\n")[1]!.split("\n```")[0]!);
const guestTools = JSON.parse(/mesh-guest\.tools '([^']+)'/.exec(recipe)![1]!);
const ownerLimit = JSON.parse(/toolsBySender\["[^"]+"\]' '([^']+)'/.exec(recipe)![1]!);
const ownerKey = /toolsBySender\["([^"]+)"\]/.exec(recipe)![1]!;
const OWNER = "!a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4";
const config = {
  tools: { profile: "coding", exec: { mode: "full" }, sessions: { visibility: "all" } },
  session: { dmScope: "per-channel-peer" },
  agents: {
    ownership: "explicit",
    defaults: { systemAgent: { agentId: "main" } },
    entries: { main: {}, "mesh-guest": { tools: guestTools, skills: [] } },
  },
  bindings,
};

function route(kind: "direct" | "group", id: string) {
  return resolveAgentRoute({ cfg: config as never, channel: "meshcore", accountId: "default", peer: { kind, id } });
}

it("only the owner node's direct messages reach the main agent", () => {
  expect(route("direct", OWNER).agentId).toBe("main");
  expect(route("direct", "!b1c2d3e4b1c2d3e4b1c2d3e4b1c2d3e4b1c2d3e4b1c2d3e4b1c2d3e4b1c2d3e4").agentId).toBe("mesh-guest");
  expect(route("group", "channel:0").agentId).toBe("mesh-guest");
  expect(route("group", OWNER).agentId).toBe("mesh-guest");
});

it("the limited owner variant leaves no tool that acts", () => {
  const dir = mkdtempSync(join(tmpdir(), "meshcore-tiers-"));
  const names = (senderId: string) =>
    createOpenClawCodingTools({
      config: { ...config, tools: { ...config.tools, toolsBySender: { [ownerKey]: ownerLimit } } },
      agentId: "main",
      sessionKey: `agent:main:meshcore:direct:${senderId}`,
      workspaceDir: dir,
      agentDir: dir,
      messageProvider: "meshcore",
      senderId,
    } as never).map((tool: { name: string }) => tool.name);
  try {
    expect(names(OWNER).filter((name) => !ownerLimit.allow.includes(name))).toEqual([]);
    expect(names(OWNER)).toContain("session_status");
    // A key that is not the exact id limits nothing, as the recipe warns.
    expect(names("!ffffffff")).toContain("exec");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("the guest agent has no tool at all, while the main agent has", () => {
  const dir = mkdtempSync(join(tmpdir(), "meshcore-tiers-"));
  const tools = (agentId: string) =>
    createOpenClawCodingTools({
      config,
      agentId,
      sessionKey: `agent:${agentId}:meshcore:direct:x`,
      workspaceDir: dir,
      agentDir: dir,
      messageProvider: "meshcore",
    } as never).map((tool: { name: string }) => tool.name);
  try {
    expect(tools("mesh-guest")).toEqual([]);
    expect(tools("main")).toContain("exec");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
