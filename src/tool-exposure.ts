import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";

/**
 * Best-effort check: can mesh traffic reach an agent that runs shell or
 * writes files? (#124, port of openclaw-meshtastic #81)
 *
 * OpenClaw's own `security audit` flags exec-capable agents only behind
 * `dmPolicy`/`groupPolicy` "open". On a mesh, "pairing" and "allowlist" are
 * weaker than on other channels: channel senders are unauthenticated and a
 * paired radio can be lost or misused, so the plugin adds its own finding.
 *
 * The host does not export its effective tool-policy resolver, so this mirrors
 * the documented layers conservatively: profile (minimal and messaging carry no
 * runtime or file-write tools; coding and full carry all; unset counts as
 * full), explicit allow lists, alsoAllow, deny lists, `group:runtime`,
 * `group:fs` and `*`. Sandboxing and exec approvals are not evaluated, so a
 * finding means "may be exposed", never "is exploitable".
 */

export const RISKY_TOOLS = [
  "exec",
  "process",
  "code_execution",
  "write",
  "edit",
  "apply_patch",
] as const;

/**
 * Tools that reach beyond the mesh conversation: send on the owner's other
 * channels (message); push text into other sessions, including the owner's
 * main session, or read them (with sessions visibility "all" that is every
 * chat the gateway holds); read files; act on paired devices or a browser.
 * A mesh message that talks the agent into one of these leaves the mesh or
 * pulls private data into a reply. gateway and cron are left out: the host
 * already refuses them to non-owner senders.
 */
export const REACH_TOOLS = [
  "message",
  "sessions_send",
  "sessions_spawn",
  "conversations_send",
  "conversations_turn",
  "sessions",
  "sessions_list",
  "sessions_history",
  "sessions_search",
  "sessions_create",
  "conversations_list",
  "subagents",
  "read",
  "ls",
  "nodes",
  "computer",
  "browser",
] as const;

const SESSION_REACH = [
  "sessions_send",
  "sessions_spawn",
  "conversations_send",
  "conversations_turn",
  "sessions",
  "sessions_list",
  "sessions_history",
  "sessions_search",
  "sessions_create",
  "conversations_list",
  "subagents",
];

const TOOL_GROUPS: Record<string, readonly string[]> = {
  "group:runtime": ["exec", "process", "code_execution"],
  "group:fs": ["read", "write", "edit", "apply_patch"],
  "group:sessions": SESSION_REACH,
  "group:messaging": ["message"],
  "group:nodes": ["nodes", "computer"],
  "group:ui": ["browser"],
  // Every built-in tool except read, write, edit, apply_patch, exec, process, canvas.
  "group:openclaw": ["code_execution", ...REACH_TOOLS.filter((t) => t !== "read")],
};

/**
 * What each built-in profile carries, limited to the tools checked here
 * (OpenClaw docs, Tool policy, profiles; same in 2026.10.5 and 2026.12.x).
 * An unknown or unset profile counts as full.
 */
const PROFILE_TOOLS: Record<string, readonly string[]> = {
  minimal: [],
  messaging: ["message", ...SESSION_REACH.filter((t) => t !== "sessions_create")],
  coding: [...RISKY_TOOLS, ...SESSION_REACH, "read", "ls"],
};

type ToolPolicyLike = {
  profile?: unknown;
  allow?: unknown;
  alsoAllow?: unknown;
  deny?: unknown;
};

function asList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function expand(entries: string[]): { all: boolean; tools: Set<string> } {
  const tools = new Set<string>();
  let all = false;
  for (const raw of entries) {
    const entry = raw.trim().toLowerCase();
    if (entry === "*") {
      all = true;
    } else if (TOOL_GROUPS[entry]) {
      for (const tool of TOOL_GROUPS[entry]!) tools.add(tool);
    } else {
      tools.add(entry === "bash" ? "exec" : entry);
    }
  }
  return { all, tools };
}

function asPolicy(value: unknown): ToolPolicyLike | undefined {
  return value && typeof value === "object" ? (value as ToolPolicyLike) : undefined;
}

type LayeredTools = {
  globalTools?: unknown;
  agentTools?: unknown;
  groupTools?: unknown;
};

/**
 * Tools from `checked` left after layering global tools, the agent's tools and
 * an optional group baseline. Each layer can only narrow what the previous one
 * allows, except that an agent's own profile/allow replaces the global one.
 */
function exposedTools(params: LayeredTools, checked: readonly string[]): string[] {
  const globalPolicy = asPolicy(params.globalTools);
  const agentPolicy = asPolicy(params.agentTools);
  const groupPolicy = asPolicy(params.groupTools);

  // Base allow set: the agent's explicit allow, else the agent's profile,
  // else the global allow, else the global profile, else everything.
  const agentAllow = asList(agentPolicy?.allow);
  const globalAllow = asList(globalPolicy?.allow);
  const profile =
    typeof agentPolicy?.profile === "string"
      ? agentPolicy.profile
      : typeof globalPolicy?.profile === "string"
        ? globalPolicy.profile
        : undefined;

  let allowed: Set<string>;
  if (agentAllow.length > 0) {
    const e = expand(agentAllow);
    allowed = e.all ? new Set(checked) : e.tools;
  } else if (typeof agentPolicy?.profile === "string" || globalAllow.length === 0) {
    const known = profile ? PROFILE_TOOLS[profile.trim().toLowerCase()] : undefined;
    allowed = new Set(known ?? checked);
  } else {
    const e = expand(globalAllow);
    allowed = e.all ? new Set(checked) : e.tools;
  }
  for (const layer of [globalPolicy, agentPolicy]) {
    const e = expand(asList(layer?.alsoAllow));
    for (const tool of e.all ? checked : e.tools) allowed.add(tool);
  }

  const denied = new Set<string>();
  let denyAll = false;
  for (const layer of [globalPolicy, agentPolicy, groupPolicy]) {
    const e = expand(asList(layer?.deny));
    denyAll ||= e.all;
    for (const tool of e.tools) denied.add(tool);
  }

  // A group baseline with its own allow list narrows further.
  const groupAllow = asList(groupPolicy?.allow);
  const groupAllowed = groupAllow.length > 0 ? expand(groupAllow) : undefined;

  if (denyAll) {
    return [];
  }
  return checked.filter(
    (tool) =>
      allowed.has(tool) &&
      !denied.has(tool) &&
      (!groupAllowed || groupAllowed.all || groupAllowed.tools.has(tool)),
  );
}

/** Shell and file-write tools left available (#81). */
export function exposedRiskyTools(params: LayeredTools): string[] {
  return exposedTools(params, RISKY_TOOLS);
}

/** Tools that reach other channels, sessions or devices left available. */
export function exposedReachTools(params: LayeredTools): string[] {
  return exposedTools(params, REACH_TOOLS);
}

type AgentEntryLike = { id?: unknown; tools?: unknown };

/**
 * The agent's own tool policy. Current hosts keep agents in the
 * agents.entries record (doctor --fix moves agents.list there); older
 * configs use the agents.list array. Both are read, entries first.
 */
export function agentToolsFor(cfg: OpenClawConfig, agentId: string): unknown {
  const agents = (cfg as { agents?: { entries?: unknown; list?: unknown } }).agents;
  const entries = agents?.entries;
  if (entries && typeof entries === "object" && !Array.isArray(entries)) {
    const entry = (entries as Record<string, unknown>)[agentId];
    if (entry && typeof entry === "object" && "tools" in entry) {
      return (entry as AgentEntryLike).tools;
    }
  }
  const list = agents?.list;
  if (!Array.isArray(list)) {
    return undefined;
  }
  const entry = (list as AgentEntryLike[]).find((a) => a && a.id === agentId);
  return entry?.tools;
}

/** Sender ids bound to an agent by an exact direct-peer binding on this channel and account. */
function boundDirectPeers(cfg: OpenClawConfig, channel: string, accountId: string): string[] {
  const bindings = (cfg as { bindings?: unknown }).bindings;
  if (!Array.isArray(bindings)) {
    return [];
  }
  const peers: string[] = [];
  for (const b of bindings) {
    const match = (b as { match?: { channel?: unknown; accountId?: unknown; peer?: { kind?: unknown; id?: unknown } } })
      ?.match;
    if (!match || match.channel !== channel) continue;
    if (match.accountId !== undefined && match.accountId !== "*" && match.accountId !== accountId) continue;
    if (match.peer?.kind === "direct" && typeof match.peer.id === "string" && match.peer.id) {
      peers.push(match.peer.id);
    }
  }
  return peers;
}

export type ToolExposureFinding = {
  checkId: string;
  severity: "info" | "warn";
  title: string;
  detail: string;
  remediation: string;
};

/**
 * The deny list the docs recommend for a mesh agent. Kept here so the audit,
 * its remediation text and the tests agree with docs/AGENT-SCOPING.md.
 */
export const MESH_AGENT_DENY = [
  "group:runtime",
  "group:fs",
  "ls",
  "group:sessions",
  "sessions_create",
  "group:messaging",
  "group:automation",
  "group:nodes",
  "group:ui",
  "group:web",
] as const;

const REMEDIATION =
  "Route mesh traffic to a dedicated agent with tools.profile \"minimal\" (or deny [\"*\"] for an agent that serves other people), or deny " +
  `${MESH_AGENT_DENY.join(", ")}, or set a groups.<id>.tools baseline. See docs/AGENT-SCOPING.md.`;

const REACH_DETAIL =
  "A mesh message that talks the agent into one of these reaches beyond the mesh: other channels, other sessions and their history (the owner's main session included), files, paired devices or a browser.";

/** Collect findings for one account. Never throws. */
export function collectToolExposureFindings(params: {
  channel: string;
  cfg: OpenClawConfig;
  accountId: string;
  dmPolicy?: string;
  /** True when DMs are only admitted with verified sender keys. */
  dmVerified: boolean;
  /** Group keys whose admitted messages start agent sessions, with their tools baseline. */
  sessionGroups: Array<{ key: string; tools?: unknown }>;
}): ToolExposureFinding[] {
  const findings: ToolExposureFinding[] = [];
  const globalTools = (params.cfg as { tools?: unknown }).tools;
  const route = (kind: "direct" | "group", id: string): string | undefined => {
    try {
      return resolveAgentRoute({
        cfg: params.cfg,
        channel: params.channel,
        accountId: params.accountId,
        peer: { kind, id },
      }).agentId;
    } catch {
      return undefined;
    }
  };

  if (params.dmPolicy !== "disabled") {
    // The general DM route, plus every sender bound to its own agent by an
    // exact peer binding (for example owner nodes bound to the main agent
    // while everyone else goes to a guest agent). Each distinct agent once.
    const defaultAgent = route("direct", "audit-probe");
    const dmRoutes: Array<{ agentId: string; peer?: string }> = defaultAgent ? [{ agentId: defaultAgent }] : [];
    for (const peer of boundDirectPeers(params.cfg, params.channel, params.accountId)) {
      const agentId = route("direct", peer);
      if (agentId && !dmRoutes.some((r) => r.agentId === agentId)) {
        dmRoutes.push({ agentId, peer });
      }
    }
    for (const { agentId, peer } of dmRoutes) {
      const suffix = peer ? `.peer.${peer}` : "";
      const who = peer ? `direct messages from ${peer} (peer binding)` : "direct messages";
      const layers = { globalTools, agentTools: agentToolsFor(params.cfg, agentId) };
      const exposed = exposedRiskyTools(layers);
      const severity = params.dmVerified ? "info" : "warn";
      const sender = params.dmVerified
        ? "DM senders are bound to their keys, but a paired radio can still be lost or misused."
        : "Mesh DM senders are mostly psk-grade: anyone holding the channel key can claim a paired node number.";
      if (exposed.length > 0) {
        findings.push({
          checkId: `channels.${params.channel}.${params.accountId}.dm_agent_tools${suffix}`,
          severity,
          title: `${params.channel} DMs may reach an agent with shell or file-write tools`,
          detail:
            `Account "${params.accountId}" routes ${who} to agent "${agentId}", whose tool policy does not deny: ${exposed.join(", ")}. ` +
            sender +
            " Best-effort check: sandboxing and exec approvals are not evaluated.",
          remediation: REMEDIATION,
        });
      }
      const reach = exposedReachTools(layers);
      if (reach.length > 0) {
        findings.push({
          checkId: `channels.${params.channel}.${params.accountId}.dm_agent_reach${suffix}`,
          severity,
          title: `${params.channel} DMs may reach an agent that can act outside the mesh`,
          detail:
            `Account "${params.accountId}" routes ${who} to agent "${agentId}", whose tool policy does not deny: ${reach.join(", ")}. ` +
            `${REACH_DETAIL} ${sender} Best-effort check.`,
          remediation: REMEDIATION,
        });
      }
    }
  }

  for (const group of params.sessionGroups) {
    const agentId = route("group", group.key);
    if (!agentId) {
      continue;
    }
    const layers = {
      globalTools,
      agentTools: agentToolsFor(params.cfg, agentId),
      groupTools: group.tools,
    };
    const exposed = exposedRiskyTools(layers);
    if (exposed.length > 0) {
      findings.push({
        checkId: `channels.${params.channel}.${params.accountId}.group_agent_tools.${group.key}`,
        severity: "warn",
        title: `${params.channel} channel "${group.key}" may reach an agent with shell or file-write tools`,
        detail:
          `Admitted messages on "${group.key}" start sessions on agent "${agentId}", and neither the agent nor the group baseline denies: ${exposed.join(", ")}. ` +
          "Channel senders are never authenticated. Best-effort check: sandboxing and exec approvals are not evaluated.",
        remediation: REMEDIATION,
      });
    }
    const reach = exposedReachTools(layers);
    if (reach.length > 0) {
      findings.push({
        checkId: `channels.${params.channel}.${params.accountId}.group_agent_reach.${group.key}`,
        severity: "warn",
        title: `${params.channel} channel "${group.key}" may reach an agent that can act outside the mesh`,
        detail:
          `Admitted messages on "${group.key}" start sessions on agent "${agentId}", and neither the agent nor the group baseline denies: ${reach.join(", ")}. ` +
          `${REACH_DETAIL} Channel senders are never authenticated. Best-effort check.`,
        remediation: REMEDIATION,
      });
    }
  }
  return findings;
}
