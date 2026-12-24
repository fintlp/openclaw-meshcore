import {
  DmPolicySchema,
  GroupPolicySchema,
  MarkdownConfigSchema,
  ReplyRuntimeConfigSchemaShape,
  ToolPolicySchema,
  buildChannelConfigSchema,
  requireOpenAllowFrom,
} from "openclaw/plugin-sdk/channel-config-schema";
import { z } from "zod";
import { meshcoreChannelConfigUiHints } from "./config-ui-hints.js";

const MeshcoreGroupSchema = z
  .object({
    requireMention: z.boolean().optional(),
    tools: ToolPolicySchema,
    skills: z.array(z.string()).optional(),
    enabled: z.boolean().optional(),
    allowFrom: z.array(z.union([z.string(), z.number()])).optional(),
    systemPrompt: z.string().optional(),
  })
  .strict();

const MeshcoreTransportSchema = z.enum(["tcp"]);

const MeshcoreSessionSendRateLimitSchema = z
  .object({
    enabled: z.boolean().optional().default(true),
    maxSends: z.number().int().min(1).optional().default(10),
    maxBytes: z.number().int().min(1).optional().default(1_270),
    windowMs: z.number().int().min(1_000).optional().default(600_000),
  })
  .strict();

const MeshcoreAccountSchemaBase = z
  .object({
    name: z.string().optional(),
    enabled: z.boolean().optional(),
    transport: MeshcoreTransportSchema.optional().default("tcp"),
    host: z.string().optional(),
    port: z.number().int().min(1).max(65535).optional(),
    dmPolicy: DmPolicySchema.optional().default("pairing"),
    allowFrom: z.array(z.union([z.string(), z.number()])).optional(),
    defaultTo: z.string().optional(),
    groupPolicy: GroupPolicySchema.optional().default("disabled"),
    groupAllowFrom: z.array(z.union([z.string(), z.number()])).optional(),
    groups: z.record(z.string(), MeshcoreGroupSchema.optional()).optional(),
    channels: z.array(z.number().int().min(0).max(7)).optional(),
    mentionPatterns: z.array(z.string()).optional(),
    markdown: MarkdownConfigSchema,
    ...ReplyRuntimeConfigSchemaShape,
    textChunkLimit: z.number().int().min(40).max(500).optional(),
    chunkNumbering: z.boolean().optional().default(true),
    chunkMode: z.enum(["length", "newline"]).optional(),
    blockStreaming: z.boolean().optional(),
    blockStreamingCoalesce: z
      .object({
        minChars: z.number().int().positive().optional(),
        maxChars: z.number().int().positive().optional(),
        idleMs: z.number().int().min(0).optional(),
      })
      .optional(),
    responsePrefix: z.string().optional(),
    sendPacing: z
      .object({
        enabled: z.boolean().optional().default(true),
        mode: z.enum(["ack", "time"]).optional().default("ack"),
        minDelayMs: z.number().int().min(0).optional().default(200),
        maxDelayMs: z.number().int().min(0).optional().default(5000),
        airtimeMargin: z.number().min(1.0).optional().default(1.25),
        ackTimeoutMs: z.number().int().min(0).optional().default(6000),
        defaultSf: z.number().int().min(6).max(12).optional().default(8),
        defaultBw: z.number().int().min(1).optional().default(62_500),
        defaultCr: z.number().int().min(1).max(8).optional().default(8),
      })
      .optional()
      .default({
        enabled: true,
        mode: "ack",
        minDelayMs: 200,
        maxDelayMs: 5000,
        airtimeMargin: 1.25,
        ackTimeoutMs: 6000,
        defaultSf: 8,
        defaultBw: 62_500,
        defaultCr: 8,
      }),
    sendRateLimit: z
      .object({
        enabled: z.boolean().optional().default(true),
        // No default for maxSends: unset means "derive from airtimeBudget"
        // (20 with the budget off, in rate-limit.ts). The host fills schema
        // defaults into the resolved config, so a default here would always
        // look explicit and the derived limit would never apply.
        maxSends: z.number().int().min(1).optional(),
        windowMs: z.number().int().min(1_000).optional().default(600_000),
      })
      .strict()
      .optional()
      .default({
        enabled: true,
        windowMs: 600_000,
      }),
    sessionSendRateLimit: MeshcoreSessionSendRateLimitSchema.optional(),
    airtimeBudget: z
      .object({
        enabled: z.boolean().optional(),
        dutyCyclePercent: z.number().gt(0).max(100).optional(),
        windowMs: z.number().int().min(60_000).max(86_400_000).optional(),
        nodeCeilingPercent: z.number().gt(0).max(100).optional(),
        floodWeight: z.number().min(1).max(10).optional(),
      })
      .strict()
      .optional(),
    inboundTurnBudget: z
      .object({
        enabled: z.boolean().optional(),
        perSender: z.number().int().min(1).max(1_000).optional(),
        perAccount: z.number().int().min(1).max(10_000).optional(),
        windowMs: z.number().int().min(10_000).max(86_400_000).optional(),
      })
      .strict()
      .optional(),
    sendRetry: z
      .object({
        enabled: z.boolean().optional().default(false),
        maxAttempts: z.number().int().min(1).max(5).optional().default(2),
        backoffMs: z.number().int().min(1_000).max(600_000).optional().default(30_000),
      })
      .strict()
      .optional()
      .default({
        enabled: false,
        maxAttempts: 2,
        backoffMs: 30_000,
      }),
    advertLat: z.number().min(-90).max(90).optional(),
    advertLon: z.number().min(-180).max(180).optional(),
    groupMonitorMode: z.enum(["digest", "session"]).optional().default("digest"),
    reportFooter: z.boolean().optional(),
    groupLog: z
      .object({
        retentionHours: z.number().int().min(1).max(8760).optional(),
        maxBytes: z.number().int().min(65_536).max(104_857_600).optional(),
        reactions: z.boolean().optional(),
      })
      .strict()
      .optional(),
    groupAlerts: z
      .object({
        enabled: z.boolean().optional(),
        keywords: z.array(z.string().trim().min(2).max(64)).max(50).optional(),
        channels: z.array(z.number().int().min(0).max(7)).optional(),
        maxPerHour: z.number().int().min(1).max(60).optional(),
      })
      .strict()
      .optional(),
    radioAlerts: z
      .object({
        enabled: z.boolean().optional(),
        noiseRiseDb: z.number().min(0).max(60).optional(),
        noiseLimitDbm: z.number().min(-150).max(0).optional(),
        receptionDropPercent: z.number().min(0).max(100).optional(),
        batteryLowMv: z.number().int().min(0).max(5000).optional(),
        quietHours: z.number().int().min(0).max(720).optional(),
        watchNodes: z
          .array(
            z
              .object({
                id: z.string().regex(/^!?[0-9a-fA-F]{12,64}$/),
                label: z.string().max(32).optional(),
                quietHours: z.number().int().min(0).max(720).optional(),
                askBattery: z.boolean().optional(),
                batteryLowMv: z.number().int().min(0).max(5000).optional(),
              })
              .strict(),
          )
          .max(50)
          .optional(),
        reminderDays: z.number().int().min(0).max(90).optional(),
      })
      .strict()
      .optional(),
    logInboundMessageContent: z.boolean().optional(),
    linkWatchdogSeconds: z.union([z.literal(0), z.number().int().min(60).max(3_600)]).optional(),
    outboundSignedPlain: z.boolean().optional().default(false),
    advertOnConnect: z.boolean().optional().default(false),
    advertIntervalHours: z.number().min(0).optional().default(0).transform((value) => {
      // 0 means disabled; any positive value is clamped to a minimum of 1 hour.
      if (value === 0) return 0;
      return Math.max(1, value);
    }),
    advertScope: z.enum(["zero-hop", "flood"]).optional().default("zero-hop"),
    commandRepliesEnabled: z.boolean().optional().default(true),
    commandPingAllowFrom: z.array(z.union([z.string(), z.number()])).optional(),
    publicStats: z.boolean().optional().default(false),
    contactBookMaxEntries: z.number().int().min(0).optional().default(500),
    contactBookExpiryDays: z.number().int().min(0).max(3650).optional().default(30),
    stationHistoryDays: z.number().int().min(0).max(365).optional().default(0),
    durability: z
      .object({
        enabled: z.boolean().optional(),
        retentionDays: z.number().int().min(1).max(365).optional(),
        maxEvents: z.number().int().min(100).optional(),
        pruneBatch: z.number().int().min(10).optional(),
        maxReplayAgeMs: z.number().int().min(60_000).optional(),
        maxDispatchAttempts: z.number().int().min(1).max(10).optional(),
        leaseMs: z.number().int().min(10_000).optional(),
        dbPath: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * Keys that carry a default. The host fills schema defaults into the resolved
 * config, so these defaults exist on the root only: on a named account they
 * would replace the root value the account is meant to inherit.
 */
const base = MeshcoreAccountSchemaBase.shape;

const MeshcoreNamedAccountSchemaBase = MeshcoreAccountSchemaBase.extend({
  transport: base.transport.unwrap(),
  dmPolicy: base.dmPolicy.unwrap(),
  groupPolicy: base.groupPolicy.unwrap(),
  chunkNumbering: base.chunkNumbering.unwrap(),
  sendPacing: base.sendPacing.unwrap(),
  sendRateLimit: base.sendRateLimit.unwrap(),
  sendRetry: base.sendRetry.unwrap(),
  groupMonitorMode: base.groupMonitorMode.unwrap(),
  outboundSignedPlain: base.outboundSignedPlain.unwrap(),
  advertOnConnect: base.advertOnConnect.unwrap(),
  advertScope: base.advertScope.unwrap(),
  commandRepliesEnabled: base.commandRepliesEnabled.unwrap(),
  publicStats: base.publicStats.unwrap(),
  contactBookMaxEntries: base.contactBookMaxEntries.unwrap(),
  contactBookExpiryDays: base.contactBookExpiryDays.unwrap(),
  stationHistoryDays: base.stationHistoryDays.unwrap(),
  advertIntervalHours: z.number().min(0).optional().transform((value) => {
    // Same clamp as the root, without the default.
    if (value === undefined || value === 0) return value;
    return Math.max(1, value);
  }),
});

export const MeshcoreAccountSchema = MeshcoreNamedAccountSchemaBase.superRefine((value, ctx) => {
  requireOpenAllowFrom({
    policy: value.dmPolicy,
    allowFrom: value.allowFrom,
    ctx,
    path: ["allowFrom"],
    message:
      'channels.meshcore.dmPolicy="open" requires channels.meshcore.allowFrom to include "*"',
  });
});

export const MeshcoreConfigSchema = MeshcoreAccountSchemaBase.extend({
  sessionSendRateLimit: MeshcoreSessionSendRateLimitSchema.optional().default({
    enabled: true,
    maxSends: 10,
    maxBytes: 1_270,
    windowMs: 600_000,
  }),
  accounts: z.record(z.string(), MeshcoreAccountSchema.optional()).optional(),
  defaultAccount: z.string().optional(),
}).superRefine((value, ctx) => {
  requireOpenAllowFrom({
    policy: value.dmPolicy,
    allowFrom: value.allowFrom,
    ctx,
    path: ["allowFrom"],
    message:
      'channels.meshcore.dmPolicy="open" requires channels.meshcore.allowFrom to include "*"',
  });
});

export const MeshcoreChannelConfigSchema = buildChannelConfigSchema(MeshcoreConfigSchema, {
  uiHints: meshcoreChannelConfigUiHints,
});
