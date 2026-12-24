import type {
  BlockStreamingCoalesceConfig,
  DmConfig,
  DmPolicy,
  GroupPolicy,
  GroupToolPolicyConfig,
  MarkdownConfig,
  OpenClawConfig,
} from "openclaw/plugin-sdk/config-contracts";
import type { BaseProbeResult } from "openclaw/plugin-sdk/core";
import type { IdentityBinding, PrefixConsistency, PrefixMatch } from "./identity-binding.js";
import type { DmIdentityDecision, DmIdentityEvidence } from "./dm-identity.js";

export type MeshcoreGroupConfig = {
  requireMention?: boolean;
  tools?: GroupToolPolicyConfig;
  skills?: string[];
  enabled?: boolean;
  allowFrom?: Array<string | number>;
  systemPrompt?: string;
};

export type MeshcoreSendPacingConfig = {
  enabled?: boolean;
  mode?: "ack" | "time";
  minDelayMs?: number;
  maxDelayMs?: number;
  airtimeMargin?: number;
  ackTimeoutMs?: number;
  defaultSf?: number;
  defaultBw?: number;
  defaultCr?: number;
};

export type MeshcoreAccountConfig = {
  name?: string;
  enabled?: boolean;
  transport?: "tcp";
  host?: string;
  port?: number;
  dmPolicy?: DmPolicy;
  allowFrom?: Array<string | number>;
  defaultTo?: string;
  groupPolicy?: GroupPolicy;
  groupAllowFrom?: Array<string | number>;
  groups?: Record<string, MeshcoreGroupConfig>;
  channels?: number[];
  mentionPatterns?: string[];
  markdown?: MarkdownConfig;
  historyLimit?: number;
  dmHistoryLimit?: number;
  dms?: Record<string, DmConfig>;
  textChunkLimit?: number;
  /** When true (default), multi-chunk DM replies are prefixed with [n/N]. Single-chunk replies are never prefixed. */
  chunkNumbering?: boolean;
  chunkMode?: "length" | "newline";
  blockStreaming?: boolean;
  blockStreamingCoalesce?: BlockStreamingCoalesceConfig;
  responsePrefix?: string;
  sendPacing?: MeshcoreSendPacingConfig;
  /** Outbound flood guard: cap airtime packets per rolling window (default 20 per 10 min). Refuses with a retry hint when tripped. Set enabled:false to disable. */
  sendRateLimit?: { enabled?: boolean; maxSends?: number; windowMs?: number };
  /** Low-level per-producing-session packet and trimmed UTF-8 byte budgets. Independent of the account guard. */
  sessionSendRateLimit?: { enabled?: boolean; maxSends?: number; maxBytes?: number; windowMs?: number };
  /** DM delivery-report auto-retry (issue #25, default disabled): retransmit when no SendConfirmed arrives within the firmware's estimated ACK window. maxAttempts counts the initial send; backoffMs is the fixed wait between attempts. Every attempt consumes sendRateLimit budget. */
  sendRetry?: { enabled?: boolean; maxAttempts?: number; backoffMs?: number };
  /** When true, inbound info logs include up to 80 characters of message text (default: metadata only). */
  logInboundMessageContent?: boolean;
  /**
   * Seconds without any data from the node before the connection is rebuilt
   * (default 300, 0 = off, minimum 60). Uses the existing local 5 s poll;
   * nothing is sent on air.
   */
  linkWatchdogSeconds?: number;
  /** Deprecated and ignored (#128): companion firmware rejects SignedPlain sends; DMs always go out as Plain. */
  outboundSignedPlain?: boolean;
  /** Override the node's advertised latitude, decimal degrees (-90..90). Both advertLat and advertLon must be set to apply. */
  advertLat?: number;
  /** Override the node's advertised longitude, decimal degrees (-180..180). Both advertLat and advertLon must be set to apply. */
  advertLon?: number;
  /** Group/broadcast monitoring mode. "digest" appends admitted group messages to a JSONL log without waking sessions (default). "session" routes them to agent sessions as before. */
  groupMonitorMode?: "digest" | "session";
  /** Footer credit line on reports, the widget and maps (default true). */
  reportFooter?: boolean;
  /** Airtime budget: charges every sent packet its real LoRa time on air (from the node's SelfInfo radio settings) and caps the bot at dutyCyclePercent of a rolling window. Default on, 9% of one hour (EU868 allows 10% for all node traffic). Charges persist across restarts. With it on, sendRateLimit.maxSends defaults to the full-size packets that fit in its window. */
  airtimeBudget?: {
    enabled?: boolean;
    dutyCyclePercent?: number;
    windowMs?: number;
    /** Measured ceiling (default 10): refuse when the node's own TX share of the last hour, from its radio stats (txAirSecs), plus the message would pass it. */
    nodeCeilingPercent?: number;
    /** Charge multiplier for a DM sent as a flood (no known direct path), default 2: repeaters air it again. */
    floodWeight?: number;
  };
  /** Cap on admitted agent turns. Default on, derived from the send limits (sessionSendRateLimit per sender, the effective sendRateLimit per account, which follows airtimeBudget); explicit values can only tighten it. */
  inboundTurnBudget?: {
    enabled?: boolean;
    perSender?: number;
    perAccount?: number;
    windowMs?: number;
  };
  /** Digest log limits (digest mode only). Defaults: 72 hours, 5 MiB per account file. */
  groupLog?: {
    /** Drop entries older than this many hours (default 72). */
    retentionHours?: number;
    /** Keep the file at most this many bytes by dropping the oldest entries (default 5242880). */
    maxBytes?: number;
    /** Also log emoji reactions on monitored channels (default false). */
    reactions?: boolean;
  };
  /** Keyword alerts on monitored channels (default off): logged group texts that match a keyword go to the alert feed. */
  groupAlerts?: {
    enabled?: boolean;
    /** Words or phrases, matched case-insensitively in the message text only, as whole words where the script has word boundaries. */
    keywords?: string[];
    /** MeshCore channel indices (0-7) to watch; empty or missing means every monitored channel. */
    channels?: number[];
    /** At most this many alerts per rolling hour (default 6); further matches are counted, not written. */
    maxPerHour?: number;
  };
  /** Warnings about the radio itself (default off): numbers go to a feed file. Nothing is sent on air, except for watchNodes[].askBattery. */
  radioAlerts?: {
    enabled?: boolean;
    /** Warn when the noise floor is this many dB above its usual level (default 6, 0 = off). */
    noiseRiseDb?: number;
    /** Warn when the noise floor is at or above this level (default -95, 0 = off). */
    noiseLimitDbm?: number;
    /** Warn when this share of the usual reception is gone (default 50, 0 = off). */
    receptionDropPercent?: number;
    /** Battery voltage in millivolts at or below which it counts as low (default 3500, 0 = off): own node and watched nodes with askBattery. */
    batteryLowMv?: number;
    /** Warn when a watched node was not heard for this many hours (default 72). */
    quietHours?: number;
    /** The owner's own nodes to watch. The label is shown in warnings. */
    watchNodes?: Array<{
      id: string;
      label?: string;
      /** For this node instead of the value above; 0 = no such warning for it. */
      quietHours?: number;
      /** ON AIR, default off: ask this node for its battery voltage once a day. */
      askBattery?: boolean;
      /** For this node instead of the value above; 0 = no such warning for it. */
      batteryLowMv?: number;
    }>;
    /** Remind about an open warning after this many days (default 7, 0 = never). */
    reminderDays?: number;
  };
  /** Send a self-advert immediately after connecting (default: false). */
  advertOnConnect?: boolean;
  /** Hours between scheduled self-adverts while connected. 0 disables scheduled adverts (default). Values >0 are clamped to a minimum of 1 hour. */
  advertIntervalHours?: number;
  /** Self-advert scope: "zero-hop" (direct-range only, default) or "flood" (mesh-wide). */
  advertScope?: "zero-hop" | "flood";
  /** Feature toggle for plugin-native command replies. This never confers identity or command authorization. */
  commandRepliesEnabled?: boolean;
  /** Optional compatibility exception: only these canonical full keys may receive a budgeted native !ping reply. */
  commandPingAllowFrom?: Array<string | number>;
  /** Opt-in: answer a DM "!stats" from any uniquely identified sender with one short station-stats line (default false). */
  publicStats?: boolean;
  /** Maximum number of entries in the persisted advert contact book (default 500, 0=unbounded). */
  contactBookMaxEntries?: number;
  /** Days without hearing a contact after which it is removed from the contact book (default 30, 0=never). */
  contactBookExpiryDays?: number;
  /** Save one line of numbers per hour (stations heard, own radio) and keep it this many days (default 0 = off, max 365). */
  stationHistoryDays?: number;
  /** Inbound durability: at-least-once delivery across gateway restarts (#48). */
  durability?: Partial<import("./durability.js").DurabilityConfig>;
};

type MeshcoreConfig = MeshcoreAccountConfig & {
  accounts?: Record<string, MeshcoreAccountConfig>;
  defaultAccount?: string;
};

export type CoreConfig = OpenClawConfig & {
  channels?: OpenClawConfig["channels"] & {
    meshcore?: MeshcoreConfig;
  };
};

export type MeshcoreMessageSecurity = {
  /** MeshCore text type: 0=Plain, 1=CliData, 2=SignedPlain. */
  txtType: number;
  /** True when the message arrived as a SignedPlain (txtType === 2) DM. */
  signedPlain: boolean;
  /** Hex of the 4-byte SignedPlain sender_prefix, when signedPlain is true and not lossy. */
  senderPrefixHex?: string;
  /** True when the SignedPlain prefix region was corrupted by the library's non-fatal decoder. */
  lossy?: boolean;
  /** How the sender_prefix relates to the resolved contact's full pubkey. */
  prefixMatch?: PrefixMatch;
  /** Tracked prefix consistency for the resolved contact (pre-observation window). */
  consistency?: PrefixConsistency;
  /** Identity binding classification for this message. */
  identityBinding: IdentityBinding;
};

/** Inbound message emitted by the MeshCore monitor. */
export type MeshcoreInboundMessage = {
  messageId: string;
  /** Conversation peer: full/pubkey-prefixed node id for DMs, channel:N for groups. */
  target: string;
  /** Full public key hex when known from contacts; otherwise the 6-byte prefix. */
  senderNodeId: string;
  senderName?: string;
  text: string;
  timestamp: number;
  isGroup: boolean;
  meshChannel: number;
  replyToId?: string;
  snr?: number;
  /** Per-frame account-scoped live radio attribution. Only unique DMs enter ingress. */
  dmIdentity?: DmIdentityDecision;
  /** Versioned intake evidence persisted with durable rows; it is not authority by itself. */
  dmIdentityEvidence?: DmIdentityEvidence;
  /** Security metadata derived from the wire frame and the selected full key. */
  meshSecurity: MeshcoreMessageSecurity;
};

export type MeshcoreSelfInfo = {
  type: number;
  txPower: number;
  maxTxPower: number;
  publicKey: Uint8Array;
  advLat: number;
  advLon: number;
  reserved: Uint8Array;
  manualAddContacts: number;
  radioFreq: number;
  radioBw: number;
  radioSf: number;
  radioCr: number;
  name: string;
};

export type MeshcoreDeviceInfo = {
  firmwareVer: number;
  reserved: Uint8Array;
  firmware_build_date: string;
  manufacturerModel: string;
};

export type MeshcoreContact = {
  publicKey: Uint8Array;
  type: number;
  flags: number;
  outPathLen: number;
  outPath: Uint8Array;
  advName: string;
  lastAdvert: number;
  advLat: number;
  advLon: number;
  lastMod: number;
};

export type MeshcoreProbe = BaseProbeResult<string> & {
  transport: "tcp";
  host: string;
  port: number;
  latencyMs?: number;
  selfInfo?: {
    nodeId: string;
    longName: string;
    shortName?: string;
    firmwareVersion: string;
    hardwareModel: string;
    batteryMv?: number;
  };
  /**
   * Listened mesh channels with their key label (#131). "open" means the key
   * is publicly known (built-in public key, hashtag-derived or all-zero).
   * Never carries key material.
   */
  channels?: MeshcoreProbeChannel[];
  /** Admitted group targets on open channels, e.g. ["channel:0"]. */
  openGroups?: string[];
};

export type MeshcoreProbeChannel = {
  target: string;
  name: string;
  access: "open" | "private" | "unknown";
  keyClass: "public-key" | "hashtag" | "zero-secret" | "private" | "unknown";
  admitted: boolean;
};

export type { MeshcoreConfig };
