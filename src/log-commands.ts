import { removeGroupAlertFeeds } from "./group-alerts.js";
import { clearGroupLogFile, describeGroupLogFile, listGroupLogPaths } from "./group-log.js";

/**
 * Owner command to clear the group log after reading a summary (#166, port of openclaw-meshtastic #133):
 *
 *   /meshcore_log_clear                show what is stored, no change
 *   /meshcore_log_clear until <time>   delete entries received at or before <time> (ISO 8601)
 *   /meshcore_log_clear all            delete everything
 *
 * Clearing also deletes the keyword alert feed. Only an owner may use it, and
 * never from a mesh channel. groupLog.retentionHours stays the hard upper limit.
 */

type CommandContext = {
  senderId?: string;
  from?: string;
  channel: string;
  channelId?: string;
  isAuthorizedSender: boolean;
  senderIsOwner?: boolean;
  /** Operator scopes of a Gateway client (Control UI, terminal UI, CLI); absent for chat channels. */
  gatewayClientScopes?: string[];
  args?: string;
  config: unknown;
};

type CommandResult = { text: string };

const MESH_CHANNELS = new Set(["meshtastic", "meshcore"]);

/**
 * Owner commands are registered with this operator scope. The host then
 * enforces it itself: a Gateway client (Control UI, terminal UI, CLI) needs
 * the admin scope, and a chat sender must be a configured command owner
 * (commands.ownerAllowFrom). It also makes the host pass senderIsOwner to
 * the handler; without a required scope a community plugin never sees it,
 * which is why the Control UI and terminal UI were refused before.
 */
export const OWNER_COMMAND_SCOPE = "operator.admin" as const;

function norm(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, "");
}

/** True when the command sender is an owner on a non-mesh channel (same rule as the MeshCore owner commands). */
export function isOwnerOnNonMeshChannel(ctx: CommandContext): boolean {
  const channel = norm(ctx.channelId ?? ctx.channel ?? "");
  if (!channel || MESH_CHANNELS.has(channel) || MESH_CHANNELS.has(norm(ctx.channel ?? ""))) {
    return false;
  }
  if (!ctx.isAuthorizedSender) {
    return false;
  }
  if (ctx.senderIsOwner === true) {
    return true;
  }
  // A Gateway client with the admin scope is the operator (Control UI,
  // terminal UI, CLI). Chat senders have no client scopes.
  if (Array.isArray(ctx.gatewayClientScopes) && ctx.gatewayClientScopes.includes(OWNER_COMMAND_SCOPE)) {
    return true;
  }
  const commands = (ctx.config as { commands?: { ownerAllowFrom?: unknown } } | undefined)?.commands;
  const entries = Array.isArray(commands?.ownerAllowFrom) ? commands.ownerAllowFrom : [];
  const ids = [ctx.senderId, ctx.from].filter((v): v is string => typeof v === "string" && v.trim() !== "");
  const candidates = new Set<string>();
  for (const id of ids) {
    const n = norm(id);
    candidates.add(n.startsWith(`${channel}:`) ? n : `${channel}:${n}`);
  }
  for (const entry of entries) {
    if (typeof entry !== "string" && typeof entry !== "number") {
      continue;
    }
    const n = norm(String(entry));
    // A wildcard never makes anyone an approver.
    if (n.includes("*")) {
      continue;
    }
    if (candidates.has(n)) {
      return true;
    }
  }
  return false;
}

/**
 * The refusal tells an authorized sender on a non-mesh channel which id to
 * add to commands.ownerAllowFrom, so the owner can finish the setup. A mesh
 * sender gets no hint.
 */
export function ownerRefusal(ctx: CommandContext): string {
  const base = "Only the owner can do this, from a non-mesh channel listed in commands.ownerAllowFrom.";
  const channel = norm(ctx.channelId ?? ctx.channel ?? "");
  const id = typeof ctx.senderId === "string" ? norm(ctx.senderId) : "";
  if (!ctx.isAuthorizedSender || !channel || MESH_CHANNELS.has(channel) || MESH_CHANNELS.has(norm(ctx.channel ?? "")) || !id) {
    return base;
  }
  const entry = id.startsWith(`${channel}:`) ? id : `${channel}:${id}`;
  return `${base} If you are the owner, add "${entry}" to commands.ownerAllowFrom.`;
}

type CommandApi = {
  registerCommand?: (command: {
    name: string;
    description: string;
    acceptsArgs?: boolean;
    requireAuth?: boolean;
    requiredScopes?: Array<typeof OWNER_COMMAND_SCOPE>;
    handler: (ctx: CommandContext) => CommandResult | Promise<CommandResult>;
  }) => void;
};

export const LOG_CLEAR_COMMAND = "meshcore_log_clear";

const USAGE =
  `Usage: /${LOG_CLEAR_COMMAND} until <time> (ISO 8601, for example 2026-01-31T18:00:00Z) ` +
  `deletes entries received at or before that time (UTC unless the time has an offset); /${LOG_CLEAR_COMMAND} all deletes everything.`;

function shortTime(iso?: string): string {
  return iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : "-";
}

function statusText(): string {
  const paths = listGroupLogPaths();
  let entries = 0;
  let reactions = 0;
  let oldest: string | undefined;
  let newest: string | undefined;
  for (const path of paths) {
    const d = describeGroupLogFile(path);
    entries += d.entries;
    reactions += d.reactions;
    if (d.oldest && (!oldest || d.oldest < oldest)) {
      oldest = d.oldest;
    }
    if (d.newest && (!newest || d.newest > newest)) {
      newest = d.newest;
    }
  }
  if (entries === 0) {
    return `The MeshCore group log is empty. ${USAGE}`;
  }
  const messages = entries - reactions;
  return (
    `The MeshCore group log holds ${messages} message${messages === 1 ? "" : "s"}` +
    (reactions > 0 ? ` and ${reactions} reaction${reactions === 1 ? "" : "s"}` : "") +
    ", " +
    `from ${shortTime(oldest)} to ${shortTime(newest)}. ${USAGE}`
  );
}

/** Parse "until <iso>", a bare ISO time, or "all". Undefined means show status. */
export function parseLogClearArgs(args?: string): { kind: "all" } | { kind: "until"; untilMs: number } | { kind: "status" } | { kind: "invalid" } {
  const words = (args ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return { kind: "status" };
  }
  if (words.length === 1 && words[0]!.toLowerCase() === "all") {
    return { kind: "all" };
  }
  const rest = words[0]!.toLowerCase() === "until" ? words.slice(1) : words;
  if (rest.length !== 1 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(rest[0]!)) {
    return { kind: "invalid" };
  }
  // The command speaks UTC (summaries print UTC times), so a time without an
  // offset is UTC, not the gateway's local time.
  const raw = rest[0]!;
  const untilMs = Date.parse(/(?:z|[+-]\d{2}:?\d{2})$/i.test(raw) ? raw : `${raw}Z`);
  return Number.isFinite(untilMs) ? { kind: "until", untilMs } : { kind: "invalid" };
}

export async function handleLogClear(ctx: CommandContext): Promise<CommandResult> {
  if (!isOwnerOnNonMeshChannel(ctx)) {
    return { text: ownerRefusal(ctx) };
  }
  const parsed = parseLogClearArgs(ctx.args);
  if (parsed.kind === "status") {
    return { text: statusText() };
  }
  if (parsed.kind === "invalid") {
    return { text: `Nothing was deleted. ${USAGE}` };
  }
  const untilMs = parsed.kind === "until" ? parsed.untilMs : undefined;
  let removed = 0;
  let kept = 0;
  try {
    for (const path of listGroupLogPaths()) {
      const r = clearGroupLogFile(path, untilMs);
      removed += r.removed;
      kept += r.kept;
    }
    removeGroupAlertFeeds();
  } catch (err) {
    return {
      text: `Clearing the MeshCore group log failed: ${err instanceof Error ? err.message : String(err)}. Deleted so far: ${removed}.`,
    };
  }
  const scope = untilMs === undefined ? "all entries" : `entries up to ${shortTime(new Date(untilMs).toISOString())}`;
  return {
    text: `Deleted ${removed} ${removed === 1 ? "entry" : "entries"} from the MeshCore group log (${scope}); ${kept} newer kept. The keyword alert feed was cleared too.`,
  };
}

export function registerLogCommands(api: CommandApi): void {
  if (typeof api.registerCommand !== "function") {
    return;
  }
  api.registerCommand({
    name: LOG_CLEAR_COMMAND,
    description: "Owner only: show or delete stored MeshCore group log messages (until <time> | all)",
    acceptsArgs: true,
    requireAuth: true,
    requiredScopes: [OWNER_COMMAND_SCOPE],
    handler: handleLogClear,
  });
}
