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

const TOOL_GROUPS: Record<string, readonly string[]> = {
  "group:runtime": ["exec", "process", "code_execution"],
  "group:fs": ["write", "edit", "apply_patch"],
};

/** Profiles whose built-in allow list contains none of RISKY_TOOLS. */
const SAFE_PROFILES = new Set(["minimal", "messaging"]);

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
      tools.add(entry);
    }
  }
  return { all, tools };
}

function asPolicy(value: unknown): ToolPolicyLike | undefined {
  return value && typeof value === "object" ? (value as ToolPolicyLike) : undefined;
}

/**
 * Risky tools left after layering global tools, the agent's tools and an
 * optional group baseline. Each layer can only narrow what the previous one
 * allows, except that an agent's own profile/allow replaces the global one.
 */
export function exposedRiskyTools(params: {
  globalTools?: unknown;
  agentTools?: unknown;
  groupTools?: unknown;
}): string[] {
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
    allowed = e.all ? new Set(RISKY_TOOLS) : e.tools;
  } else if (typeof agentPolicy?.profile === "string" || globalAllow.length === 0) {
    allowed = profile && SAFE_PROFILES.has(profile) ? new Set() : new Set(RISKY_TOOLS);
  } else {
    const e = expand(globalAllow);
    allowed = e.all ? new Set(RISKY_TOOLS) : e.tools;
  }
  for (const layer of [globalPolicy, agentPolicy]) {
    const e = expand(asList(layer?.alsoAllow));
    for (const tool of e.all ? RISKY_TOOLS : e.tools) allowed.add(tool);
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
  return RISKY_TOOLS.filter(
    (tool) =>
      allowed.has(tool) &&
      !denied.has(tool) &&
      (!groupAllowed || groupAllowed.all || groupAllowed.tools.has(tool)),
  );
}

type AgentEntryLike = { id?: unknown; tools?: unknown };

function agentToolsFor(cfg: OpenClawConfig, agentId: string): unknown {
  const list = (cfg as { agents?: { list?: unknown } }).agents?.list;
  if (!Array.isArray(list)) {
    return undefined;
  }
  const entry = (list as AgentEntryLike[]).find((a) => a && a.id === agentId);
  return entry?.tools;
}

export type ToolExposureFinding = {
  checkId: string;
  severity: "info" | "warn";
  title: string;
  detail: string;
  remediation: string;
};

const REMEDIATION =
  "Route mesh traffic to a dedicated agent that denies exec, process, code_execution, write, edit and apply_patch " +
  '(or uses tools.profile "messaging"), or set a groups.<id>.tools baseline. See docs/AGENT-SCOPING.md.';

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
    const agentId = route("direct", "audit-probe");
    if (agentId) {
      const exposed = exposedRiskyTools({ globalTools, agentTools: agentToolsFor(params.cfg, agentId) });
      if (exposed.length > 0) {
        findings.push({
          checkId: `channels.${params.channel}.${params.accountId}.dm_agent_tools`,
          severity: params.dmVerified ? "info" : "warn",
          title: `${params.channel} DMs may reach an agent with shell or file-write tools`,
          detail:
            `Account "${params.accountId}" routes direct messages to agent "${agentId}", whose tool policy does not deny: ${exposed.join(", ")}. ` +
            (params.dmVerified
              ? "DM senders are bound to their keys, but a paired radio can still be lost or misused."
              : "Mesh DM senders are mostly psk-grade: anyone holding the channel key can claim a paired node number.") +
            " Best-effort check: sandboxing and exec approvals are not evaluated.",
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
    const exposed = exposedRiskyTools({
      globalTools,
      agentTools: agentToolsFor(params.cfg, agentId),
      groupTools: group.tools,
    });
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
  }
  return findings;
}
