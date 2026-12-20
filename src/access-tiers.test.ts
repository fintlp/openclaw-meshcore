import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpenClawCodingToolsAsync } from "openclaw/plugin-sdk/agent-harness";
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

async function toolsFor(params: { agentId: string; senderId: string; dir: string; toolsBySender?: unknown }) {
  const tools = { ...config.tools, ...(params.toolsBySender ? { toolsBySender: params.toolsBySender } : {}) };
  return await createOpenClawCodingToolsAsync({
    config: { ...config, tools },
    agentId: params.agentId,
    sessionKey: `agent:${params.agentId}:meshcore:direct:${params.senderId}`,
    workspaceDir: params.dir,
    agentDir: params.dir,
    messageProvider: "meshcore",
    senderId: params.senderId,
    senderIsOwner: false,
  } as never);
}

async function withDir(run: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "meshcore-tiers-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Older hosts remove a forbidden tool from the list. Newer hosts keep it listed
// and refuse the call, so the test calls it and looks at the effect.
async function canWrite(senderId: string, key: string, dir: string) {
  const tools = await toolsFor({ agentId: "main", senderId, dir, toolsBySender: { [key]: ownerLimit } });
  const path = join(dir, `${senderId.slice(1, 9)}-${key.length}.txt`);
  await tools.find((tool) => tool.name === "write")?.execute("call", { path, content: "x" } as never);
  return existsSync(path);
}

it("the limited owner variant refuses to act for the owner node", async () => {
  expect(ownerLimit.allow).toEqual(["session_status", "web_search", "web_fetch", "memory_search", "memory_get"]);
  await withDir(async (dir) => {
    expect(await canWrite(OWNER, ownerKey, dir)).toBe(false);
    // Proof that the check can fail: a key without "!" limits nothing, as the recipe warns.
    expect(await canWrite(OWNER, ownerKey.replace("!", ""), dir)).toBe(true);
  });
});

it("the guest agent has no tool at all, while the main agent has", async () => {
  await withDir(async (dir) => {
    expect(await toolsFor({ agentId: "mesh-guest", senderId: "!ffffffff", dir })).toEqual([]);
    expect((await toolsFor({ agentId: "main", senderId: OWNER, dir })).map((tool) => tool.name)).toContain("exec");
  });
});
