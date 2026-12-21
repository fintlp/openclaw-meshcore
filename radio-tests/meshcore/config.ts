/**
 * Harness config (JSON). See radio-tests/meshcore.config.example.json and
 * radio-tests/RUNBOOK.md. Nothing here is read by the plugin or the gateway.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { expandHome } from "../core/util.js";

const PublicKeyHex = z
  .string()
  .regex(/^!?[0-9a-fA-F]{64}$/, "full public key, 64 hex characters")
  .transform((s) => s.replace(/^!/, "").toLowerCase());

export const ConfigSchema = z.object({
  gateway: z.object({
    /** The gateway radio's full public key. The peer only ever sends DMs to it. */
    publicKey: PublicKeyHex,
    /** Where the gateway's radio listens (TCP 5000). Used only to refuse a peer at the same address. */
    host: z.string().min(1),
    port: z.number().int().default(5000),
    accountId: z.string().default("default"),
    logFile: z.string().default("~/.openclaw/logs/gateway.log"),
    stateDir: z.string().default("~/.openclaw/state"),
    launchdLabel: z.string().default("ai.openclaw.gateway"),
  }),
  peer: z.object({
    transport: z.enum(["tcp", "serial"]),
    host: z.string().optional(),
    port: z.number().int().default(5000),
    serialPath: z.string().optional(),
  }),
  forbidden: z
    .object({ hosts: z.array(z.string()).default([]), serialPaths: z.array(z.string()).default([]) })
    .default({ hosts: [], serialPaths: [] }),
  limits: z
    .object({
      peerTxSecondsPerRun: z.number().positive().max(300).default(60),
      peerTxSecondsPerHour: z.number().positive().max(360).default(120),
      /**
       * DMs the peer may send while it has no direct path to the gateway
       * (flood-routed through any repeater in range). The first DM usually
       * floods once; its reply teaches both nodes the direct path.
       */
      maxFloodSends: z.number().int().min(0).default(1),
      replyTimeoutSec: z.number().int().positive().default(180),
      pauseBetweenCasesSec: z.number().int().min(5).default(20),
    })
    .default({ peerTxSecondsPerRun: 60, peerTxSecondsPerHour: 120, maxFloodSends: 1, replyTimeoutSec: 180, pauseBetweenCasesSec: 20 }),
  expect: z
    .object({
      textChunkLimit: z.number().int().positive().default(127),
      chunkNumbering: z.boolean().default(true),
      perSenderTurns: z.number().int().positive().default(10),
      /** Above this noise floor the radio-health case warns that results may come from the site. */
      maxNoiseFloorDbm: z.number().min(-150).max(0).default(-100),
      /** The same for the share of damaged packets. */
      maxDamagedPercent: z.number().min(0).max(100).default(40),
    })
    .default({ textChunkLimit: 127, chunkNumbering: true, perSenderTurns: 10, maxNoiseFloorDbm: -100, maxDamagedPercent: 40 }),
  /** Unattended runs, see RUNBOOK. Not used by a run you start yourself. */
  auto: z
    .object({
      /** Opt-in groups for the full run. "cli" also checks sending. */
      with: z.array(z.enum(["cli", "stress", "ping"])).default(["cli"]),
      pluginDir: z.string().default("~/.openclaw/extensions/meshcore"),
      /** Where the one-line result goes, through `openclaw message send`. Leave out to only write the report. */
      notify: z.object({ channel: z.string().min(1), target: z.string().min(1), account: z.string().optional() }).optional(),
    })
    .default({ with: ["cli"], pluginDir: "~/.openclaw/extensions/meshcore" }),
  openclawBin: z.string().default("openclaw"),
  workDir: z.string().default("~/openclaw-radio-tests"),
});

export type HarnessConfig = z.infer<typeof ConfigSchema>;

export function loadConfig(path: string): HarnessConfig {
  const raw = JSON.parse(readFileSync(expandHome(path), "utf8")) as unknown;
  const cfg = ConfigSchema.parse(raw);
  if (cfg.peer.transport === "tcp" && !cfg.peer.host) throw new Error("peer.host is required for tcp");
  if (cfg.peer.transport === "serial" && !cfg.peer.serialPath) throw new Error("peer.serialPath is required for serial");
  cfg.gateway.logFile = expandHome(cfg.gateway.logFile);
  cfg.gateway.stateDir = expandHome(cfg.gateway.stateDir);
  cfg.workDir = expandHome(cfg.workDir);
  cfg.auto.pluginDir = expandHome(cfg.auto.pluginDir);
  return cfg;
}
