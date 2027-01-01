import { createHash } from "node:crypto";
import { Constants } from "@liamcottle/meshcore.js";
import { startNodeAirtimeSampler } from "./node-airtime-sampler.js";
import { createOwnGpsReader } from "./own-gps.js";
import { resolveLoggerBackedRuntime } from "openclaw/plugin-sdk/extension-shared";
import type { ChannelAccountSnapshot } from "openclaw/plugin-sdk/status-helpers";
import { resolveMeshcoreAccount, type ResolvedMeshcoreAccount } from "./accounts.js";
import {
  formatMeshcoreOpenChannelWarning,
  resolveMeshcoreAdmittedOpenChannels,
  resolveMeshcoreRuntimeGroupPolicy,
  type MeshcoreChannelLabel,
} from "./channel-class.js";
import { shouldSkipConnectAdvert, startAdvertScheduler } from "./advert-scheduler.js";
import { createAccountStatusSink } from "./channel-api.js";
import {
  contactHasMissingMetadata,
  DEFAULT_CONTACT_BOOK_EXPIRY_DAYS,
  getContactBookEntries,
  getContactByPubkey,
  POSITION_RESYNC_AFTER_MS,
  rememberContact,
} from "./contact-book.js";
import {
  classifySignedPlainPrefix,
  ensureIdentityBindingEvictionListener,
  formatSignedPlainLogLine,
  getTrackedConstantPrefix,
  parseSignedPlainPayload,
  readPrefixConsistency,
  recordPrefixObservation,
  resolveIdentityBinding,
  type IdentityBinding,
  type PrefixConsistency,
  type PrefixMatch,
} from "./identity-binding.js";
import {
  createThrottledContactSync,
  syncContactsFromNode,
} from "./contact-sync.js";
import { flushPendingDiscoverySummaryWrites } from "./discovery-summary.js";
import {
  connectMeshcoreDevice,
  disconnectMeshcoreDevice,
  getMeshcoreDevice,
  refreshMeshcoreDeviceContacts,
  type MeshcoreDeviceHandle,
} from "./device-client.js";
import {
  appendGroupAlert,
  GroupAlertGate,
  pruneGroupAlertFeed,
  resolveGroupAlertPolicy,
} from "./group-alerts.js";
import {
  appendGroupLogEntry,
  GROUP_LOG_PRUNE_INTERVAL_MS,
  MAX_LOGGED_REACTIONS_PER_HOUR,
  pruneGroupLog,
  ReactionLogGate,
  resolveGroupLogLimits,
} from "./group-log.js";
import { cleanMeshName, cleanMeshText } from "./mesh-text.js";
import type { MeshcoreReaction } from "./reaction.js";
import { isOutboundEcho, rememberOutboundEcho } from "./echo-dedupe.js";
import { readNodeStatusSnapshot, updateNodeGps, updateNodeStationStats, updateNodeStatusOps } from "./node-status.js";
import { handleMeshcoreInbound } from "./inbound.js";
import { DEFAULT_DURABILITY_CONFIG, type DurabilityStore } from "./durability.js";
import {
  formatMeshcoreChannelTarget,
  formatMeshcoreNodeId,
  isMeshcoreGroupTarget,
  parseMeshcoreChannelIndex,
  parseMeshcoreNodeId,
} from "./normalize.js";
import { countPacket, packetKindOf } from "./packet-kinds.js";
import { bytesToHex, hexToBytes } from "./protocol.js";
import {
  createDmIdentityEvidence,
  decideDmIdentity,
  dmIdentityDigestsEqual,
  fullKeySha256,
  parseDmIdentityEvidence,
  type DmIdentityDecision,
} from "./dm-identity.js";
import { formatMeshcoreEndpoint } from "./transport.js";
import { getMeshcoreRuntime } from "./runtime.js";
import { sendMessageMeshcore } from "./send.js";
import { SessionSendRateLimitExceededError } from "./session-rate-limit.js";
import { resolveLinkWatchdogMs, startLinkWatchdog } from "./link-watchdog.js";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import type { CoreConfig, MeshcoreInboundMessage } from "./types.js";
import { collectStationHistory } from "./station-history-source.js";
import { resolveStationHistoryDays, startStationHistory } from "./station-history.js";
import { collectRadioReadings, resolveRadioAlertPolicy } from "./radio-alerts-source.js";
import { startRadioAlerts } from "./radio-alerts.js";
import { startRemoteBattery } from "./remote-battery.js";

const CHANNEL_ID = "meshcore" as const;

/** How often a long connection re-reads the node's contact list so old contacts can expire. */
const CONTACT_EXPIRY_SYNC_MS = 24 * 60 * 60 * 1000;

const MESSAGE_POLL_MS = 5_000;
/**
 * Poll intervals without any answer before the link counts as dead: 60 s. The
 * node answers within milliseconds, so this is far beyond any normal delay.
 * Counted in intervals, not in clock time, so a machine that was asleep or a
 * busy process does not end a healthy link.
 */
const MAX_UNANSWERED_POLL_INTERVALS = 12;

// Track the last staleness-based position re-sync per contact so a moving
// peer triggers at most one getContacts call per POSITION_RESYNC_AFTER_MS window.
const lastPositionResyncByContact = new Map<string, number>();

function positionResyncKey(accountId: string, pubkeyHex: string): string {
  return `${accountId}:${pubkeyHex}`;
}

/** @internal Reset staleness-based re-sync tracking; tests only. */
export function resetPositionResyncStateForTests(): void {
  lastPositionResyncByContact.clear();
  dmIdentityRefreshes.clear();
  dmIdentityDropLogs.clear();
}


const dmIdentityRefreshes = new Map<string, Promise<void>>();
const dmIdentityDropLogs = new Map<string, { at: number; suppressed: number }>();

async function refreshDmIdentitySnapshot(params: {
  accountId: string;
  handle: MeshcoreDeviceHandle;
  contactBookMaxEntries?: number;
}): Promise<void> {
  const existing = dmIdentityRefreshes.get(params.accountId);
  if (existing) return existing;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refresh = (async () => {
    try {
      await Promise.race([
        refreshMeshcoreDeviceContacts({
          handle: params.handle,
          contactBookMaxEntries: params.contactBookMaxEntries,
        }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("DM identity contact sync timeout")), 10_000);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  })();
  dmIdentityRefreshes.set(params.accountId, refresh);
  try {
    await refresh;
  } finally {
    if (dmIdentityRefreshes.get(params.accountId) === refresh) {
      dmIdentityRefreshes.delete(params.accountId);
    }
  }
}

async function decideWithOneContactRefresh(params: {
  accountId: string;
  handle: MeshcoreDeviceHandle;
  wirePrefix: Uint8Array | readonly number[];
  contactBookMaxEntries?: number;
}): Promise<{ decision: DmIdentityDecision; syncFailed: boolean }> {
  let decision = currentMeshcoreDmIdentity(params);
  if (decision.status === "unique" || decision.status === "invalid") {
    return { decision, syncFailed: false };
  }
  try {
    await refreshDmIdentitySnapshot(params);
  } catch {
    return { decision, syncFailed: true };
  }
  decision = currentMeshcoreDmIdentity(params);
  return { decision, syncFailed: false };
}

function dmIdentityLogFingerprint(message: MeshcoreInboundMessage): string {
  return message.dmIdentityEvidence?.wirePrefixHex ??
    (message.dmIdentity?.status === "unique" ? message.dmIdentity.fullKey.slice(0, 12) : "unknown");
}

function logDmIdentityDrop(params: {
  runtime: RuntimeEnv;
  accountId: string;
  reason: string;
  fingerprint: string;
}): void {
  const now = Date.now();
  const key = params.accountId + ":" + params.reason;
  const prior = dmIdentityDropLogs.get(key);
  if (prior && now - prior.at < 60_000) {
    prior.suppressed += 1;
    return;
  }
  const suppressed = prior?.suppressed ?? 0;
  dmIdentityDropLogs.set(key, { at: now, suppressed: 0 });
  params.runtime.log?.(
    `[${params.accountId}] meshcore: DM identity drop reason=${params.reason} fingerprint=${params.fingerprint.slice(0, 12)} suppressed=${suppressed}`,
  );
}

function shouldResyncPosition(stored: { lastAdvert: number }, accountId: string, pubkeyHex: string): boolean {
  if (stored.lastAdvert <= 0) {
    return false;
  }
  const elapsedMs = Date.now() - stored.lastAdvert * 1000;
  if (elapsedMs <= POSITION_RESYNC_AFTER_MS) {
    return false;
  }
  const key = positionResyncKey(accountId, pubkeyHex);
  const lastResync = lastPositionResyncByContact.get(key) ?? 0;
  if (Date.now() - lastResync <= POSITION_RESYNC_AFTER_MS) {
    return false;
  }
  lastPositionResyncByContact.set(key, Date.now());
  return true;
}

export type MeshcoreMonitorOptions = {
  accountId?: string;
  config?: CoreConfig;
  runtime?: RuntimeEnv;
  abortSignal?: AbortSignal;
  statusSink?: (patch: {
    lastInboundAt?: number;
    lastOutboundAt?: number;
    lastError?: string;
    connected?: boolean;
    lastConnectedAt?: number;
    lastEventAt?: number;
    lastTransportActivityAt?: number;
  }) => void;
  onMessage?: (
    message: MeshcoreInboundMessage,
    handle: MeshcoreDeviceHandle,
  ) => void | Promise<void>;
  reconnectCount?: number;
  lastRestartReason?: string;
  lastRestartAt?: number;
  /** Inbound durability store (#48); replay runs once after connect. */
  durability?: DurabilityStore | null;
};

function toIso(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

function channelIndexFromPacket(channel: number): number {
  if (Number.isFinite(channel) && channel >= 0 && channel <= 7) {
    return channel;
  }
  return 0;
}

/**
 * The host shows message ids to the agent and writes them to logs, so an id
 * must never carry the sender's own words.
 */
function messageTextHash(text: string | undefined): string {
  return createHash("sha256").update(String(text ?? "")).digest("hex").slice(0, 16);
}

function messageIdFromContactMessage(
  message: { senderTimestamp?: number; text?: string },
  selectedFullKey?: string,
): string {
  // Full-key attribution prevents two same-prefix keys from sharing delivery
  // identity. Non-unique frames never reach dedupe or a consumer.
  const identity = selectedFullKey ?? "invalid";
  const timestamp = Number(message.senderTimestamp ?? Date.now());
  const hash = messageTextHash(message.text);
  return "mc-dm-" + identity + "-" + timestamp + "-" + hash;
}

function messageIdFromChannelMessage(message: {
  channelIdx?: number;
  senderTimestamp?: number;
  text?: string;
}): string {
  const channel = Number(message.channelIdx ?? 0);
  const timestamp = Number(message.senderTimestamp ?? Date.now());
  const hash = messageTextHash(message.text);
  return `mc-ch-${channel}-${timestamp}-${hash}`;
}

export function currentMeshcoreDmIdentity(params: {
  accountId: string;
  handle: MeshcoreDeviceHandle;
  wirePrefix: Uint8Array | readonly number[];
}): DmIdentityDecision {
  return decideDmIdentity({
    accountId: params.accountId,
    wirePrefix: params.wirePrefix,
    radioContacts: params.handle.contacts,
    accountContacts: getContactBookEntries(params.accountId).map((entry) => ({
      ...entry,
      accountId: params.accountId,
    })),
  });
}

function rawWirePrefix(value: unknown): Uint8Array | readonly number[] {
  return value instanceof Uint8Array || Array.isArray(value)
    ? (value as Uint8Array | readonly number[])
    : [];
}

export function buildInboundMessage(params: {
  message: Record<string, unknown>;
  handle: MeshcoreDeviceHandle;
  isGroup: boolean;
  accountId: string;
}): MeshcoreInboundMessage | null {
  const rawText = String(params.message.text ?? "").trim();
  if (!rawText || isOutboundEcho(rawText)) return null;

  const meshChannel = channelIndexFromPacket(Number(params.message.channelIdx ?? 0));
  const txtType = Number(params.message.txtType ?? 0);
  const isSignedPlain = txtType === 2 && !params.isGroup;
  let text = rawText;
  let senderPrefixHex: string | null = null;
  let lossy = false;
  if (isSignedPlain) {
    const parsed = parseSignedPlainPayload(rawText);
    text = parsed.text;
    senderPrefixHex = parsed.senderPrefixHex;
    lossy = parsed.lossy;
  }

  const timestamp = Number(params.message.senderTimestamp ?? Date.now()) * 1000;
  const snr = typeof params.message.snr === "number" ? params.message.snr : undefined;
  if (params.isGroup) {
    const target = formatMeshcoreChannelTarget(meshChannel);
    return {
      messageId: messageIdFromChannelMessage(params.message),
      target,
      senderNodeId: target,
      text,
      timestamp,
      isGroup: true,
      meshChannel,
      ...(snr === undefined ? {} : { snr }),
      meshSecurity: { txtType, signedPlain: false, identityBinding: "prefix-only" },
    };
  }

  const wirePrefix = rawWirePrefix(params.message.pubKeyPrefix);
  const dmIdentity = currentMeshcoreDmIdentity({
    accountId: params.accountId,
    handle: params.handle,
    wirePrefix,
  });
  const unique = dmIdentity.status === "unique" ? dmIdentity : undefined;
  const dmIdentityEvidence = unique
    ? createDmIdentityEvidence({ wirePrefix, fullKey: unique.fullKey })
    : undefined;
  const nodeId = unique?.nodeId ?? "!unresolved";

  let prefixMatch: PrefixMatch = "unresolved";
  let consistency: PrefixConsistency = "insufficient";
  let identityBinding: IdentityBinding = "prefix-only";
  if (isSignedPlain && unique) {
    // Diagnostics are computed against THE selected key. A separate cache
    // lookup must never attach a grade belonging to a different full key.
    const resolvedPubkey = hexToBytes(unique.fullKey);
    prefixMatch = classifySignedPlainPrefix({
      senderPrefixHex,
      publicKey: resolvedPubkey,
      lossy,
    });
    const trackedConstantPrefix = getTrackedConstantPrefix(resolvedPubkey, params.accountId);
    recordPrefixObservation({
      publicKey: resolvedPubkey,
      senderPrefixHex,
      prefixMatch,
      accountId: params.accountId,
    });
    consistency = readPrefixConsistency(resolvedPubkey, params.accountId);
    identityBinding = resolveIdentityBinding({
      signedPlain: true,
      senderPrefixHex,
      prefixMatch,
      consistency,
      trackedConstantPrefix,
    });
  }

  return {
    messageId: messageIdFromContactMessage(params.message, unique?.fullKey),
    target: nodeId,
    senderNodeId: nodeId,
    ...(unique?.name === undefined ? {} : { senderName: unique.name }),
    text,
    timestamp,
    isGroup: false,
    meshChannel,
    ...(snr === undefined ? {} : { snr }),
    dmIdentity,
    ...(dmIdentityEvidence === undefined ? {} : { dmIdentityEvidence }),
    meshSecurity: {
      txtType,
      signedPlain: isSignedPlain,
      senderPrefixHex: senderPrefixHex ?? undefined,
      lossy: isSignedPlain ? lossy : undefined,
      prefixMatch,
      consistency,
      identityBinding,
    },
  };
}

export function formatInboundLogLine(params: {
  accountId: string;
  message: MeshcoreInboundMessage;
  logMessageContent: boolean;
}): string {
  const kind = params.message.isGroup ? "group" : "dm";
  const meta = `[${params.accountId}] inbound ${kind} from ${params.message.senderNodeId} on ${params.message.target} id=${params.message.messageId}`;
  if (!params.logMessageContent) {
    return `${meta} (${params.message.text.length} chars)`;
  }
  return `${meta}: ${cleanMeshText(params.message.text).replace(/\s+/g, " ").slice(0, 80)}`;
}

const lastOpenChannelWarning = new Map<string, string>();

/**
 * Logs one warning per admitted open channel (#131). Repeated identically on
 * every reconnect would be noise, so the same set is logged once per account
 * per process. console.warn: child-logger lines do not reach gateway.log
 * (issue #14) and this line is security evidence. Never throws.
 */
export function warnAdmittedOpenChannels(params: {
  cfg: CoreConfig;
  account: ResolvedMeshcoreAccount;
  labels: readonly MeshcoreChannelLabel[] | undefined;
  warn?: (line: string) => void;
}): string[] {
  try {
    const open = resolveMeshcoreAdmittedOpenChannels(params);
    const key = open.map((label) => `${label.index}:${label.keyClass}`).join(",");
    if ((lastOpenChannelWarning.get(params.account.accountId) ?? "") === key) {
      return [];
    }
    lastOpenChannelWarning.set(params.account.accountId, key);
    const lines = open.map((label) => formatMeshcoreOpenChannelWarning(params.account.accountId, label));
    const warn = params.warn ?? ((line: string) => console.warn(line));
    for (const line of lines) {
      warn(line);
    }
    return lines;
  } catch {
    return [];
  }
}

/** @internal Test helper. */
export function resetOpenChannelWarningsForTests(): void {
  lastOpenChannelWarning.clear();
}

export function monitorMeshcoreProvider(
  opts: MeshcoreMonitorOptions,
): Promise<{ stop: () => void }> {
  const core = getMeshcoreRuntime();
  const cfg = opts.config ?? (core.config.current() as CoreConfig);
  const account = resolveMeshcoreAccount({
    cfg,
    accountId: opts.accountId,
  });

  const runtime: RuntimeEnv = resolveLoggerBackedRuntime(
    opts.runtime,
    core.logging.getChildLogger(),
  );

  if (!account.configured) {
    return Promise.reject(
      new Error(
        `MeshCore is not configured for account "${account.accountId}" (need host in channels.meshcore).`,
      ),
    );
  }

  const logger = core.logging.getChildLogger({
    channel: "meshcore",
    accountId: account.accountId,
  });
  const logMessageContent = account.config.logInboundMessageContent === true;

  // Set once the connection exists. A throw anywhere later in startup (after
  // the link watchdog and the listeners are live) must release them and the
  // node's client slot, or an orphaned watchdog could later end the next,
  // healthy connection.
  let cleanupOnStartupError: (() => void) | null = null;
  return (async () => {
    const handle = await connectMeshcoreDevice({
      accountId: account.accountId,
      host: account.host,
      port: account.port,
      reconnectCount: opts.reconnectCount ?? 0,
      lastRestartReason: opts.lastRestartReason,
      lastRestartAt: opts.lastRestartAt,
      advertLat: account.config.advertLat,
      advertLon: account.config.advertLon,
      contactBookMaxEntries: account.config.contactBookMaxEntries,
    });

    // Shared dispatch path for live intake and durability replay (#48, m4):
    // one builder, identical params, channel filter applied in both modes.
    const allowedChannels = new Set(account.config.channels ?? [0]);
    const groupsDisabled = resolveMeshcoreRuntimeGroupPolicy({ cfg, account }) === "disabled";

    const dmSendReply = async (
      target: string,
      text: string,
      replyToId?: string,
      purpose?: "dm" | "pairing",
      sessionKey?: string,
    ) => {
      try {
        const { sendMessageMeshcore } = await import("./send.js");
        await sendMessageMeshcore(target, text, {
          cfg,
          accountId: account.accountId,
          replyTo: replyToId,
          deviceHandle: handle,
          purpose: purpose ?? "dm",
          sessionKey,
        });
        rememberOutboundEcho(text);
        opts.statusSink?.({ lastOutboundAt: Date.now() });
        core.channel.activity.record({
          channel: CHANNEL_ID,
          accountId: account.accountId,
          direction: "outbound",
        });
      } catch (err) {
        // Session flood refusals must reach the host's delivery onError as the
        // typed retryable failure, without a second target-bearing plugin log.
        if (err instanceof SessionSendRateLimitExceededError) {
          throw err;
        }
        // Only agent replies carry a session key. Their failure must reach the
        // host too: it logs the error and does not count the reply as
        // delivered. Swallowing it here made a lost reply look like a sent one.
        if (sessionKey !== undefined) {
          throw err;
        }
        // A failed reply (e.g. a pairing challenge to a prefix-only sender whose
        // full pubkey is not yet known) must not fail the inbound/pairing flow.
        const targetLabel = purpose === "pairing" ? target.slice(0, 13) : target;
        const detail = purpose === "pairing" ? "" : ": " + String(err);
        console.error(
          `[${account.accountId}] ${purpose === "pairing" ? "pairing" : "DM"} reply to ${targetLabel} failed (non-fatal)${detail}`,
        );
        if (purpose === "pairing") {
          // The host controller owns pending-record expiry and its
          // onReplyError hook, so pairing delivery failures must reach that
          // path. Replies to native commands stay non-fatal.
          throw err;
        }
      }
    };

    const blockedGroupReply = async (target: string) => {
      runtime.error?.(
        `[${account.accountId}] blocked outbound reply to group ${target}: groups are receive-only`,
      );
    };

    // Digest log writes are best effort: a full disk or a permission error is
    // logged and swallowed so it can never reach the gateway process.
    const groupLogLimits = resolveGroupLogLimits(account.config.groupLog);

    // Keyword alerts (#166), off by default: a logged group text that matches
    // a keyword is appended to the alert feed for an owner automation to
    // forward. Nothing is sent from here. Errors stay here.
    const groupAlertPolicy = resolveGroupAlertPolicy(account.config.groupAlerts);
    const groupAlertGate = groupAlertPolicy.enabled ? new GroupAlertGate(groupAlertPolicy) : undefined;
    let lastAlertFeedPrune = 0;
    const pruneAlertFeed = () => {
      try {
        pruneGroupAlertFeed(account.accountId, groupLogLimits.retentionHours);
      } catch (err) {
        runtime.error?.(
          `[${account.accountId}] meshcore group alert feed prune failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      lastAlertFeedPrune = Date.now();
    };
    if ((account.config.groupMonitorMode ?? "digest") === "digest") {
      pruneAlertFeed();
    }
    const groupAlertHook = (
      admitted: MeshcoreInboundMessage,
      ts: string,
      senderPubkeyPrefix: string | undefined,
    ) => {
      if (!groupAlertGate) {
        return;
      }
      try {
        if (Date.now() - lastAlertFeedPrune >= GROUP_LOG_PRUNE_INTERVAL_MS) {
          pruneAlertFeed();
        }
        const channelIndex = parseMeshcoreChannelIndex(admitted.target) ?? -1;
        const { decision, keywords } = groupAlertGate.decide(channelIndex, admitted.text);
        if (decision.action !== "write") {
          return;
        }
        appendGroupAlert(
          {
            ts,
            channel: admitted.target,
            ...(senderPubkeyPrefix ? { senderPubkeyPrefix } : {}),
            ...(admitted.senderName ? { name: admitted.senderName } : {}),
            keywords,
            text: admitted.text,
            ...(decision.suppressedBefore > 0 ? { suppressed: decision.suppressedBefore } : {}),
          },
          account.accountId,
        );
        runtime.log?.(
          `[${account.accountId}] group alert written on ${admitted.target} (keywords: ${keywords.length})`,
        );
      } catch (err) {
        runtime.error?.(
          `[${account.accountId}] meshcore group alert write failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };

    const groupDigestHook =
      (inbound: MeshcoreInboundMessage) => (admitted: MeshcoreInboundMessage) => {
        try {
          const text = cleanMeshText(admitted.text);
          if (!text) {
            return;
          }
          const name = cleanMeshName(admitted.senderName ?? "");
          const ts = new Date().toISOString();
          const senderPubkeyPrefix = /^[0-9a-f]{12}$/i.test(inbound.senderNodeId)
            ? inbound.senderNodeId.slice(0, 12)
            : undefined;
          appendGroupLogEntry(
            {
              ts,
              channel: admitted.target,
              ...(senderPubkeyPrefix ? { senderPubkeyPrefix } : {}),
              ...(name ? { name } : {}),
              text,
            },
            account.accountId,
            groupLogLimits,
          );
          groupAlertHook(
            { ...admitted, text, senderName: name || undefined },
            ts,
            senderPubkeyPrefix,
          );
        } catch (err) {
          runtime.error?.(
            `[${account.accountId}] meshcore group digest write failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      };

    // Emoji reactions on monitored channels (groupLog.reactions, default off).
    // A log line and nothing else: no alert, no session event, no reply.
    const reactionLogGate = new ReactionLogGate();
    const groupReactionHook = (admitted: MeshcoreInboundMessage, reaction: MeshcoreReaction) => {
      if (account.config.groupLog?.reactions !== true) {
        return;
      }
      try {
        const gate = reactionLogGate.decide();
        if (gate !== "log") {
          if (gate === "first-drop") {
            runtime.log?.(
              `[${account.accountId}] group log: more than ${MAX_LOGGED_REACTIONS_PER_HOUR} reactions in an hour, further ones are not logged`,
            );
          }
          return;
        }
        const name = cleanMeshName(admitted.senderName ?? reaction.claimedName ?? "");
        appendGroupLogEntry(
          {
            ts: new Date().toISOString(),
            channel: admitted.target,
            ...(name ? { name } : {}),
            kind: "reaction",
            ...(reaction.emoji ? { emoji: cleanMeshText(reaction.emoji) } : {}),
            replyToHash: reaction.targetHash,
          },
          account.accountId,
          groupLogLimits,
        );
      } catch (err) {
        runtime.error?.(
          `[${account.accountId}] meshcore group digest write failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };

    const durCfg = { ...DEFAULT_DURABILITY_CONFIG, ...account.config.durability };

    const dispatchNormalized = async (
      inbound: MeshcoreInboundMessage,
      dispatchOpts?: { replayOf?: number; replayReceivedAt?: number; abortSignal?: AbortSignal },
    ): Promise<void> => {
      if (
        inbound.isGroup &&
        !allowedChannels.has(parseMeshcoreChannelIndex(inbound.target) ?? -1)
      ) {
        if (dispatchOpts?.replayOf !== undefined) {
          opts.durability?.deadLetter(account.accountId, dispatchOpts.replayOf, "channel-not-monitored");
        }
        return;
      }
      await handleMeshcoreInbound({
        message: inbound,
        account,
        config: cfg,
        runtime,
        sendReply: inbound.isGroup ? blockedGroupReply : dmSendReply,
        statusSink: opts.statusSink,
        durability: opts.durability,
        replayOf: dispatchOpts?.replayOf,
        replayReceivedAt: dispatchOpts?.replayReceivedAt,
        abortSignal: dispatchOpts?.abortSignal,
        onAdmittedGroup:
          inbound.isGroup && groupMonitorMode === "digest" ? groupDigestHook(inbound) : undefined,
        onAdmittedGroupReaction:
          inbound.isGroup && groupMonitorMode === "digest" ? groupReactionHook : undefined,
      });
    };

    const unsubscribers: Array<() => void> = [];
    let settled = false;
    let resolveMonitor: ((value: { stop: () => void }) => void) | null = null;
    let rejectMonitor: ((reason: Error) => void) | null = null;
    // minor 3: resolved by doCleanup so a replayed turn stops waiting on a
    // dead socket instead of running to the 5-minute cap.
    let resolveDisconnected: (() => void) | null = null;
    // Shared lifetime signal for replay work; doCleanup covers both a real
    // socket disconnect and the external abort path.
    const replayLifetimeAbort = new AbortController();
    const disconnectedPromise = new Promise<void>((resolve) => {
      resolveDisconnected = resolve;
    });
    const groupMonitorMode = account.config.groupMonitorMode ?? "digest";
    if (groupMonitorMode === "digest") {
      try {
        pruneGroupLog(account.accountId, groupLogLimits);
      } catch (err) {
        runtime.error?.(
          `[${account.accountId}] meshcore group digest prune failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // Keep the identity-binding observation store bounded: evict entries
    // whose contacts are pruned by contactBookMaxEntries.
    ensureIdentityBindingEvictionListener();

    // The schema sets the root default; an account config that did not pass
    // through it (or a named account without the key) falls back to the same
    // default here.
    const contactBookExpiryDays =
      account.config.contactBookExpiryDays ?? DEFAULT_CONTACT_BOOK_EXPIRY_DAYS;

    const contactSync = createThrottledContactSync({
      getContacts: async () => handle.connection.getContacts(),
      rememberContact,
      accountId: account.accountId,
      contactBookMaxEntries: account.config.contactBookMaxEntries,
      contactBookExpiryDays,
      selfPublicKey: handle.selfInfo?.publicKey,
      log: (message) => logger.info(message),
      debugLog: (message) => {
        if (core.logging.shouldLogVerbose()) {
          logger.debug?.(message);
        }
      },
      throttleMs: 60_000,
    });

    let advertScheduler: ReturnType<typeof startAdvertScheduler> | undefined;

    const doCleanup = () => {
      if (settled) return;
      settled = true;
      replayLifetimeAbort.abort();
      resolveDisconnected?.();
      contactSync.dispose();
      advertScheduler?.dispose();
      // Flush pending throttled discovery-summary writes so the final
      // contact-book change of this session is not lost to the stop.
      flushPendingDiscoverySummaryWrites();
      for (const unsubscribe of unsubscribers) {
        unsubscribe();
      }
      clearInterval(pollTimer);
      if (contactExpiryTimer) {
        clearInterval(contactExpiryTimer);
      }
      void disconnectMeshcoreDevice(account.accountId, handle);
    };
    cleanupOnStartupError = doCleanup;

    // meshcore.js invokes every connection listener from its own setTimeout,
    // so a synchronous throw in one of them is an uncaught exception, and
    // OpenClaw exits the whole gateway on that (all channels go down). Every
    // listener registered on the connection below goes through this guard.
    const guardListener =
      <A extends unknown[]>(name: string, fn: (...args: A) => void) =>
      (...args: A): void => {
        try {
          fn(...args);
        } catch (err) {
          const line = `[${account.accountId}] ${name} listener failed: ${String(err)}`;
          try {
            logger.error?.(line);
            runtime.error?.(line);
          } catch {
            // Logging must never turn a contained failure into a crash.
          }
        }
      };

    const onContactMsgRecv = (message: Record<string, unknown>) => {
      opts.statusSink?.({
        lastEventAt: Date.now(),
        lastTransportActivityAt: Date.now(),
      });
      void (async () => {
        try {
          let inbound = buildInboundMessage({
            message,
            handle,
            isGroup: false,
            accountId: account.accountId,
          });
          if (!inbound) return;

          // The security boundary is BEFORE logging-as-ingress, custom
          // observation hooks, durability, pairing, and normal dispatch.
          const current = await decideWithOneContactRefresh({
            accountId: account.accountId,
            handle,
            wirePrefix: rawWirePrefix(message.pubKeyPrefix),
            contactBookMaxEntries: account.config.contactBookMaxEntries,
          });
          if (current.syncFailed) {
            logDmIdentityDrop({
              runtime, accountId: account.accountId, reason: "contact-sync-failed",
              fingerprint: dmIdentityLogFingerprint(inbound),
            });
            return;
          }
          if (current.decision.status !== "unique") {
            logDmIdentityDrop({
              runtime, accountId: account.accountId, reason: current.decision.status,
              fingerprint: dmIdentityLogFingerprint(inbound),
            });
            return;
          }
          if (
            inbound.dmIdentity?.status !== "unique" ||
            inbound.dmIdentity.fullKey !== current.decision.fullKey
          ) {
            inbound = buildInboundMessage({
              message, handle, isGroup: false, accountId: account.accountId,
            });
            if (!inbound) return;
          }
          if (inbound.meshSecurity.identityBinding === "mismatch") {
            logDmIdentityDrop({
              runtime, accountId: account.accountId, reason: "mismatch",
              fingerprint: dmIdentityLogFingerprint(inbound),
            });
            return;
          }
          if (inbound.meshSecurity.signedPlain) {
            console.log(
              formatSignedPlainLogLine({
                timestamp: new Date(inbound.timestamp).toISOString(),
                accountId: account.accountId,
                prefixHex: inbound.meshSecurity.senderPrefixHex ?? null,
                prefixMatch: inbound.meshSecurity.prefixMatch ?? "unresolved",
                consistency: inbound.meshSecurity.consistency ?? "insufficient",
                binding: inbound.meshSecurity.identityBinding,
                lossy: inbound.meshSecurity.lossy ?? false,
              }),
            );
          }
          logger.info(
            formatInboundLogLine({
              accountId: account.accountId,
              message: inbound,
              logMessageContent,
            }),
          );
          core.channel.activity.record({
            channel: CHANNEL_ID,
            accountId: account.accountId,
            direction: "inbound",
            at: inbound.timestamp,
          });
          if (opts.onMessage) {
            await opts.onMessage(inbound, handle);
            return;
          }
          await dispatchNormalized(inbound);
        } catch (err) {
          const line = `[${account.accountId}] DM inbound handler failed: ${String(err)}`;
          logger.error?.(line);
          runtime.error?.(line);
        }
      })();
    };

    const onChannelMsgRecv = (message: Record<string, unknown>) => {
      opts.statusSink?.({
        lastEventAt: Date.now(),
        lastTransportActivityAt: Date.now(),
      });
      void (async () => {
        try {
          const inbound = buildInboundMessage({
            message,
            handle,
            isGroup: true,
            accountId: account.accountId,
          });
          if (!inbound) {
            return;
          }
          const meshChannel = channelIndexFromPacket(Number(message.channelIdx ?? 0));
          if (!allowedChannels.has(meshChannel)) {
            if (core.logging.shouldLogVerbose()) {
              logger.debug?.(
                `[${account.accountId}] skip mesh channel ${meshChannel} (not in allowlist)`,
              );
            }
            return;
          }

          // groupPolicy "disabled" ends here, before the message text can
          // reach a log, the activity record or a custom onMessage consumer.
          // handleMeshcoreInbound checks the policy again (replays use it).
          if (groupsDisabled) {
            runtime.log?.(`meshcore: drop group sender ${inbound.senderNodeId} (policy=disabled)`);
            return;
          }

          logger.info(
            formatInboundLogLine({
              accountId: account.accountId,
              message: inbound,
              logMessageContent,
            }),
          );

          core.channel.activity.record({
            channel: CHANNEL_ID,
            accountId: account.accountId,
            direction: "inbound",
            at: inbound.timestamp,
          });

          if (groupMonitorMode === "digest") {
            await dispatchNormalized(inbound);
            return;
          }

          if (opts.onMessage) {
            await opts.onMessage(inbound, handle);
            return;
          }

          await dispatchNormalized(inbound);
        } catch (err) {
          const line = `[${account.accountId}] channel inbound handler failed: ${String(err)}`;
          logger.error?.(line);
          runtime.error?.(line);
        }
      })();
    };

    const onDisconnected = () => {
      const now = Date.now();
      updateNodeStatusOps(
        { connectionState: "disconnected", since: toIso(now) },
        account.accountId,
      );
      opts.statusSink?.({
        connected: false,
        lastEventAt: now,
        lastTransportActivityAt: now,
      });
      if (settled) return;
      doCleanup();
      rejectMonitor?.(new Error("MeshCore device disconnected"));
    };

    // meshcore.js emits response events by NUMERIC code (Constants.ResponseCodes):
    // ContactMsgRecv = 7 (ContactMsgRecvV3 = 16 is normalised into 7 by the library),
    // ChannelMsgRecv = 8 (ChannelMsgRecvV3 = 17 -> 8). Only connected/disconnected/error/rx/tx
    // are emitted as strings. Registering on the friendly names never fires.
    const EVENT_CONTACT_MSG_RECV = 7;
    const EVENT_CHANNEL_MSG_RECV = 8;
    const guardedOnContactMsgRecv = guardListener("contact message", onContactMsgRecv);
    handle.connection.on(EVENT_CONTACT_MSG_RECV, guardedOnContactMsgRecv);
    const guardedOnChannelMsgRecv = guardListener("channel message", onChannelMsgRecv);
    handle.connection.on(EVENT_CHANNEL_MSG_RECV, guardedOnChannelMsgRecv);
    const guardedOnDisconnected = guardListener("disconnect", onDisconnected);
    handle.connection.on("disconnected", guardedOnDisconnected);

    unsubscribers.push(() => handle.connection.off(EVENT_CONTACT_MSG_RECV, guardedOnContactMsgRecv));
    unsubscribers.push(() => handle.connection.off(EVENT_CHANNEL_MSG_RECV, guardedOnChannelMsgRecv));
    unsubscribers.push(() => handle.connection.off("disconnected", guardedOnDisconnected));

    // Link watchdog: the 5 s poll below is answered by the node over the same
    // connection, so a healthy link is normally never silent for long. A connection
    // that stays open while the node sends nothing (seen once on the
    // Meshtastic side for 32 min, no socket error) ends the lifecycle after
    // linkWatchdogSeconds, and the host reconnects. Stopped by doCleanup().
    const endDeadLink = (reason: string, logLine: string) => {
      if (settled || opts.abortSignal?.aborted) {
        return;
      }
      // Cleanup and the reconnect first: a throwing log or status write
      // must never leave the dead link in place.
      doCleanup();
      rejectMonitor?.(new Error(`MeshCore ${reason}`));
      try {
        console.log(`[${account.accountId}] meshcore: ${logLine}`);
        const now = Date.now();
        updateNodeStatusOps(
          { connectionState: "disconnected", since: toIso(now) },
          account.accountId,
        );
        opts.statusSink?.({
          connected: false,
          lastError: reason,
          lastEventAt: now,
        });
      } catch {
        // status reporting is best effort
      }
    };
    const linkWatchdogMs = resolveLinkWatchdogMs(account.config.linkWatchdogSeconds);
    const linkWatchdog = startLinkWatchdog({
      timeoutMs: linkWatchdogMs,
      onSilent: (silentMs) => {
        const seconds = Math.round(silentMs / 1_000);
        endDeadLink(
          `link silent for ${seconds} s`,
          `no data from the node for ${seconds} s although the connection is open; reconnecting (linkWatchdogSeconds ${linkWatchdogMs / 1_000})`,
        );
      },
    });
    unsubscribers.push(linkWatchdog.stop);
    // The gateway health monitor restarts channels whose transport looks idle
    // (stale-socket on a 30-min threshold). On a quiet mesh no DM/group frame
    // arrives for hours, but meshcore.js still receives frames constantly
    // (adverts, flood traffic, our own poll responses) and emits "rx" per
    // frame. Forward that as transport activity so the watchdog sees the
    // truth: the socket is alive, just silent (issue #3 — 90.5% of observed
    // restarts landed on exactly 2100.000s, a watchdog artifact, not a drop).
    const onRx = () => {
      linkWatchdog.touch();
      opts.statusSink?.({ lastTransportActivityAt: Date.now() });
    };
    const guardedOnRx = guardListener("rx", onRx);
    handle.connection.on("rx", guardedOnRx);
    unsubscribers.push(() => handle.connection.off("rx", guardedOnRx));

    // The node reports every packet its radio hears. Only the kind is counted
    // here, for the dashboard feed; the packet itself is not kept.
    const guardedOnLogRx = guardListener("receive log", (packet: { raw?: unknown }) => {
      const kind = packetKindOf(packet?.raw);
      if (kind) countPacket(account.accountId, kind);
    });
    handle.connection.on(Constants.PushCodes.LogRxData, guardedOnLogRx);
    unsubscribers.push(() => handle.connection.off(Constants.PushCodes.LogRxData, guardedOnLogRx));

    // Advert pushes carry full pubkeys (PushCodes.Advert = 0x80 in auto-add mode,
    // PushCodes.NewAdvert = 0x8A in manual-add mode) — cache them so 6-byte DM
    // prefixes become addressable reply targets. NewAdvert carries the full
    // contact metadata advertised by the peer; store every field in the contact
    // book (issue #11).
    const EVENT_ADVERT = 0x80;
    const EVENT_NEW_ADVERT = 0x8a;
    const onAdvert = (advert: Record<string, unknown>) => {
      try {
        const pk = advert.publicKey;
        const bytes =
          pk instanceof Uint8Array
            ? pk
            : Array.isArray(pk)
              ? new Uint8Array(pk as number[])
              : undefined;
        if (!bytes || bytes.length !== 32) {
          return;
        }
        rememberContact(
          {
            publicKey: bytes,
            type: typeof advert.type === "number" ? advert.type : undefined,
            flags: typeof advert.flags === "number" ? advert.flags : undefined,
            outPathLen: typeof advert.outPathLen === "number" ? advert.outPathLen : undefined,
            outPath:
              advert.outPath instanceof Uint8Array
                ? advert.outPath
                : Array.isArray(advert.outPath)
                  ? new Uint8Array(advert.outPath as number[])
                  : undefined,
            advName: typeof advert.advName === "string" ? advert.advName : undefined,
            lastAdvert: typeof advert.lastAdvert === "number" ? advert.lastAdvert : undefined,
            advLat: typeof advert.advLat === "number" ? advert.advLat : undefined,
            advLon: typeof advert.advLon === "number" ? advert.advLon : undefined,
            lastMod: typeof advert.lastMod === "number" ? advert.lastMod : undefined,
            identityBasis: "firmware-advert-verified",
          },
          account.accountId,
          account.config.contactBookMaxEntries,
        );
      } catch {
        // best-effort cache
      }
    };
    const onNewAdvert = (advert: Record<string, unknown>) => {
      // 0x8A arrives with full metadata; store it directly.
      onAdvert(advert);
    };

    const onLegacyAdvert = (advert: Record<string, unknown>) => {
      // 0x80 only carries the pubkey for known contacts. Remember what we have,
      // then schedule a debounced contact-list sync if the stored entry still
      // lacks metadata, or if the stored position is stale enough that a moving
      // peer may have updated coordinates (issue #18 item 3).
      onAdvert(advert);
      try {
        const pk = advert.publicKey;
        const bytes =
          pk instanceof Uint8Array
            ? pk
            : Array.isArray(pk)
              ? new Uint8Array(pk as number[])
              : undefined;
        if (!bytes || bytes.length !== 32) {
          return;
        }
        const stored = getContactByPubkey(bytes, account.accountId);
        if (!stored) {
          return;
        }
        if (contactHasMissingMetadata(stored)) {
          contactSync.schedule();
          return;
        }
        const pubkeyHex = bytesToHex(bytes).toLowerCase();
        if (shouldResyncPosition(stored, account.accountId, pubkeyHex)) {
          contactSync.schedule();
        }
      } catch {
        // best-effort scheduling
      }
    };

    const guardedOnLegacyAdvert = guardListener("advert", onLegacyAdvert);
    handle.connection.on(EVENT_ADVERT, guardedOnLegacyAdvert);
    const guardedOnNewAdvert = guardListener("new advert", onNewAdvert);
    handle.connection.on(EVENT_NEW_ADVERT, guardedOnNewAdvert);
    unsubscribers.push(() => handle.connection.off(EVENT_ADVERT, guardedOnLegacyAdvert));
    unsubscribers.push(() => handle.connection.off(EVENT_NEW_ADVERT, guardedOnNewAdvert));

    // SendConfirmed pushes (0x82): update transport activity timestamp
    const onSendConfirmed = () => {
      opts.statusSink?.({
        lastEventAt: Date.now(),
        lastTransportActivityAt: Date.now(),
      });
    };
    const guardedOnSendConfirmed = guardListener("send confirmed", onSendConfirmed);
    handle.connection.on(Constants.PushCodes.SendConfirmed, guardedOnSendConfirmed);
    unsubscribers.push(() => handle.connection.off(Constants.PushCodes.SendConfirmed, guardedOnSendConfirmed));

    // Periodically drain any queued messages (firmware may emit MsgWaiting push).
    // Never more than one poll at a time: meshcore.js waits for the answer
    // without a timeout and does not tie an answer to its request, so further
    // polls on a node that stopped answering would each keep listeners and a
    // pending promise, and one answer would release all of them at once into a
    // burst of new requests. A single lost answer would therefore stop message
    // intake for good, while adverts and the stats queries keep the link
    // watchdog content. A poll without an answer for
    // MAX_UNANSWERED_POLL_INTERVALS ends the lifecycle instead, and the host
    // reconnects.
    let pollPending = false;
    let unansweredIntervals = 0;
    const onPollAnswer = guardListener("poll answer", () => {
      unansweredIntervals = 0;
    });
    // Every message is an answer to one of the requests inside a poll, so a
    // long queue does not count as silence.
    handle.connection.on(EVENT_CONTACT_MSG_RECV, onPollAnswer);
    handle.connection.on(EVENT_CHANNEL_MSG_RECV, onPollAnswer);
    unsubscribers.push(() => handle.connection.off(EVENT_CONTACT_MSG_RECV, onPollAnswer));
    unsubscribers.push(() => handle.connection.off(EVENT_CHANNEL_MSG_RECV, onPollAnswer));
    const pollTimer = setInterval(() => {
      if (pollPending) {
        unansweredIntervals += 1;
        if (unansweredIntervals >= MAX_UNANSWERED_POLL_INTERVALS) {
          const seconds = (unansweredIntervals * MESSAGE_POLL_MS) / 1_000;
          endDeadLink(
            `message poll unanswered for ${seconds} s`,
            `the node did not answer the message poll for ${seconds} s; reconnecting`,
          );
        }
        return;
      }
      pollPending = true;
      unansweredIntervals = 0;
      void (async () => {
        try {
          await handle.connection.getWaitingMessages();
        } catch {
          // Best-effort polling.
        } finally {
          pollPending = false;
        }
      })();
    }, MESSAGE_POLL_MS);

    // Contacts expire after a sync of the node's contact list. Connects and
    // adverts already trigger one; this covers a long quiet connection. Local
    // companion frames only, nothing on air.
    // Not needed when expiry is off (0).
    const contactExpiryTimer =
      contactBookExpiryDays > 0
        ? setInterval(() => contactSync.schedule(), CONTACT_EXPIRY_SYNC_MS)
        : undefined;

    // Node radio stats feed the measured airtime ceiling (no airtime cost);
    // every 5 min the node's core/radio/packet counters go into the status file
    // (read only, local companion frames).
    const stopAirtimeSampler = startNodeAirtimeSampler({
      connection: handle.connection as unknown as Parameters<typeof startNodeAirtimeSampler>[0]["connection"],
      accountId: account.accountId,
      log: (line) => console.log(line),
      onStationStats: (stats) => updateNodeStationStats(stats, account.accountId),
      afterStationStats: createOwnGpsReader({
        connection: handle.connection as unknown as Parameters<typeof createOwnGpsReader>[0]["connection"],
        publicKey: handle.selfInfo?.publicKey,
        onGps: (gps) => updateNodeGps(gps, account.accountId),
      }),
    });
    unsubscribers.push(stopAirtimeSampler);

    // Station history, off by default: one line of numbers per hour, local file only.
    unsubscribers.push(
      startStationHistory({
        accountId: account.accountId,
        retentionDays: resolveStationHistoryDays(account.config.stationHistoryDays),
        collect: (nowMs) => collectStationHistory({ accountId: account.accountId }, nowMs),
        log: (line) => console.log(line),
      }),
    );

    // Radio warnings, off by default: compares the numbers above, writes to a local feed file only.
    unsubscribers.push(
      startRadioAlerts({
        accountId: account.accountId,
        enabled: account.config.radioAlerts?.enabled === true,
        historyDays: resolveStationHistoryDays(account.config.stationHistoryDays),
        policy: resolveRadioAlertPolicy(account.config.radioAlerts),
        collect: (nowMs) => collectRadioReadings(account.accountId, account.config.radioAlerts, nowMs),
        log: (line) => console.log(line),
      }),
    );

    // Battery of the owner's remote nodes, off by default. ON AIR: one small request per listed node and day.
    unsubscribers.push(
      startRemoteBattery({
        account,
        connection: handle.connection,
        enabled: account.config.radioAlerts?.enabled === true,
        nodes: account.config.radioAlerts?.watchNodes,
        log: (line) => console.log(line),
      }),
    );

    opts.statusSink?.({
      connected: true,
      lastConnectedAt: Date.now(),
      lastEventAt: Date.now(),
      lastTransportActivityAt: Date.now(),
    });

    // One-shot contact-list sync on connect: fetches full metadata for contacts
    // the node already knows about (issue #11).
    void syncContactsFromNode({
      getContacts: async () => handle.connection.getContacts(),
      rememberContact,
      accountId: account.accountId,
      contactBookMaxEntries: account.config.contactBookMaxEntries,
      contactBookExpiryDays,
      selfPublicKey: handle.selfInfo?.publicKey,
      log: (message) => logger.info(message),
      debugLog: (message) => {
        if (core.logging.shouldLogVerbose()) {
          logger.debug?.(message);
        }
      },
    });

    // console.log, not logger.info: child-logger info lines do not reach
    // gateway.log (issue #14), and this line is the channel's liveness
    // evidence. Same as openclaw-meshtastic.
    console.log(
      `[${account.accountId}] connected to MeshCore at ${formatMeshcoreEndpoint({ host: account.host, port: account.port })}`,
    );

    // Open channel warning (#131): an admitted group on a channel with a
    // publicly known key (public, hashtag-derived or zero secret). Visibility
    // only: admission and transmit behaviour do not change.
    warnAdmittedOpenChannels({ cfg, account, labels: handle.channels });

    // Start scheduled/connected adverts after the handshake (position admin
    // already applied during connect). This respects the configured scope and
    // airtime settings documented in USAGE.md.
    advertScheduler = startAdvertScheduler({
      connection: handle.connection,
      accountId: account.accountId,
      config: {
        advertOnConnect: account.config.advertOnConnect ?? false,
        advertIntervalHours: account.config.advertIntervalHours ?? 0,
        advertScope: account.config.advertScope ?? "zero-hop",
      },
      // console.log, not logger.info: the child logger's info lines never
      // reach gateway.log (issue #14 pattern, verified in #38) — adverts
      // change over-the-air state and must be auditable.
      log: (message) => console.log(message),
    });
    if (account.config.advertOnConnect) {
      void (async () => {
        try {
          // advertOnConnect fires on every reconnect, but we skip it when the
          // last advert is still fresh relative to the configured interval so
          // we do not spam the mesh on flaky connections.
          const snapshot = readNodeStatusSnapshot(account.accountId);
          const intervalHours = account.config.advertIntervalHours ?? 0;
          const lastAdvertAt = snapshot?.lastAdvertAt;
          if (shouldSkipConnectAdvert(lastAdvertAt, intervalHours)) {
            // The guard only skips when lastAdvertAt is defined and parseable.
            const elapsedHours =
              (Date.now() - new Date(lastAdvertAt!).getTime()) / (60 * 60 * 1000);
            // console.log: guard decisions are airtime evidence (#38) and the
            // child logger's info lines never reach gateway.log.
            console.log(
              `[${account.accountId}] connect advert skipped (last advert ${elapsedHours.toFixed(1)}h ago, interval ${intervalHours}h)`,
            );
            return;
          }
          await advertScheduler!.sendAdvert(undefined, "connect");
        } catch (error) {
          console.error(
            `[${account.accountId}] connect advert failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      })();
    }

    // Durability replay (#48): runs AFTER all listeners, polling, and the
    // disconnect handler are registered (review M-3), so an abort or socket
    // loss during replay is seen immediately and the stale-socket watchdog is
    // fed throughout. claimNext counts each attempt at claim; afterId skips
    // rows already tried this pass (review M-1); each event races the
    // remaining deadline so one slow turn cannot stall startup.
    if (opts.durability) {
      const store = opts.durability;
      opts.statusSink?.({
        connected: true,
        lastConnectedAt: Date.now(),
        lastTransportActivityAt: Date.now(),
      });
      const stale = store.sweepStale(account.accountId, durCfg.maxReplayAgeMs);
      if (stale.length > 0) {
        runtime.log?.(
          `[${account.accountId}] durability: ${stale.length} stale pending event(s) dead-lettered (older than maxReplayAgeMs)`,
        );
      }
      const deadline = Date.now() + 5 * 60_000;
      let claimed = 0;
      let lastClaimId = 0;
      let nullStreak = 0;
      for (;;) {
        // M1: stop on abort AND on a dropped socket (settled) — replaying over
        // a dead connection loses replies while marking rows dispatched.
        if (opts.abortSignal?.aborted || settled) {
          break;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          runtime.log?.(
            `[${account.accountId}] durability replay time-capped after ${claimed} event(s); remainder replays next start`,
          );
          break;
        }
        const ev = store.claimNext(
          account.accountId,
          durCfg.maxDispatchAttempts,
          durCfg.leaseMs,
          lastClaimId,
        );
        if (!ev) {
          // nit 2: a guard-truncated pass resumes once before declaring empty.
          nullStreak += 1;
          if (nullStreak >= 2) {
            break;
          }
          continue;
        }
        nullStreak = 0;
        lastClaimId = ev.id;
        claimed += 1;
        let raw: MeshcoreInboundMessage | null = null;
        let rawJson: string | null = null;
        try {
          rawJson = store.rawJsonOf(ev.id);
          raw = rawJson ? (JSON.parse(rawJson) as MeshcoreInboundMessage) : null;
        } catch {
          raw = null;
        }
        // minor 4: unparseable rows AND non-text payloads (e.g. recorded
        // command frames) dead-letter immediately instead of looping boots.
        if (!raw || typeof raw.text !== "string") {
          store.deadLetter(account.accountId, ev.id, raw ? "not-replayable" : "corrupt-raw");
          continue;
        }
        if (!raw.isGroup) {
          const evidence = parseDmIdentityEvidence(rawJson);
          if (!evidence) {
            store.deadLetter(account.accountId, ev.id, "dm-identity-no-evidence");
            continue;
          }
          const current = await decideWithOneContactRefresh({
            accountId: account.accountId,
            handle,
            wirePrefix: hexToBytes(evidence.wirePrefixHex),
            contactBookMaxEntries: account.config.contactBookMaxEntries,
          });
          if (current.syncFailed) {
            // Temporary radio/contact failure: claim returns to pending and
            // maxDispatchAttempts still bounds retries across restarts.
            store.releaseClaim(account.accountId, ev.id, "dm-identity-contact-sync");
            continue;
          }
          if (current.decision.status === "ambiguous") {
            store.deadLetter(account.accountId, ev.id, "dm-identity-ambiguous");
            continue;
          }
          if (current.decision.status !== "unique") {
            store.deadLetter(account.accountId, ev.id, "dm-identity-stale");
            continue;
          }
          const digestMatches = dmIdentityDigestsEqual(
            evidence.fullKeySha256,
            fullKeySha256(current.decision.fullKey),
          );
          const canonicalRouteMatches =
            ev.kind === "direct" &&
            ev.peerId === current.decision.nodeId &&
            raw.senderNodeId === current.decision.nodeId &&
            raw.target === current.decision.nodeId;
          if (
            !digestMatches ||
            !canonicalRouteMatches ||
            raw.meshSecurity?.identityBinding === "mismatch"
          ) {
            store.deadLetter(account.accountId, ev.id, "dm-identity-stale");
            continue;
          }
          // Stored decisions are never trusted. Re-enter the shared inbound
          // path with CURRENT validated facts and the original evidence.
          raw = {
            ...raw,
            senderNodeId: current.decision.nodeId,
            target: current.decision.nodeId,
            senderName: current.decision.name,
            dmIdentity: current.decision,
            dmIdentityEvidence: evidence,
          };
        }
        const replayAbort = new AbortController();
        const abortReplay = () => replayAbort.abort();
        if (replayLifetimeAbort.signal.aborted) {
          replayAbort.abort();
        }
        replayLifetimeAbort.signal.addEventListener("abort", abortReplay, { once: true });
        let onAbortOnce: (() => void) | null = null;
        const abortPromise = new Promise<void>((resolve) => {
          if (opts.abortSignal?.aborted || settled) {
            replayAbort.abort();
            resolve();
            return;
          }
          onAbortOnce = () => {
            replayAbort.abort();
            resolve();
          };
          opts.abortSignal?.addEventListener("abort", onAbortOnce, { once: true });
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            dispatchNormalized(raw, {
              replayOf: ev.id,
              replayReceivedAt: ev.receivedAt,
              abortSignal: replayAbort.signal,
            }),
            abortPromise,
            disconnectedPromise,
            new Promise((resolve) => {
              timer = setTimeout(resolve, remaining);
            }),
          ]);
        } catch (err) {
          store.releaseClaim(
            account.accountId,
            ev.id,
            err instanceof Error ? err.message : String(err),
          );
        } finally {
          // If timeout/disconnect/abort won the race, cancel the still-pending
          // dispatch. If dispatch already completed, finalization already ran
          // and this is a harmless no-op.
          replayAbort.abort();
          replayLifetimeAbort.signal.removeEventListener("abort", abortReplay);
          if (timer !== undefined) {
            clearTimeout(timer);
          }
          if (onAbortOnce) {
            opts.abortSignal?.removeEventListener("abort", onAbortOnce);
          }
        }
      }
      if (claimed > 0) {
        runtime.log?.(`[${account.accountId}] durability replay: ${claimed} event(s) claimed`);
      }
      if (opts.abortSignal?.aborted) {
        runtime.log?.(`[${account.accountId}] durability replay aborted after ${claimed} event(s)`);
        doCleanup();
        return { stop: () => {} };
      }
    }

    return new Promise<{ stop: () => void }>((resolve, reject) => {
      resolveMonitor = resolve;
      rejectMonitor = reject;

      const onAbort = () => {
        if (settled) return;
        doCleanup();
        resolve({ stop: () => {} });
      };
      opts.abortSignal?.addEventListener("abort", onAbort, { once: true });

      // M1: an abort that fired before this point (incl. while durability is
      // off) must still settle the monitor.
      if (opts.abortSignal?.aborted && !settled) {
        onAbort();
        return;
      }

      if (settled) {
        opts.abortSignal?.removeEventListener("abort", onAbort);
        reject(new Error("MeshCore device disconnected during startup"));
      }
    });
  })().catch((error: unknown) => {
    cleanupOnStartupError?.();
    throw error;
  });
}
