/**
 * Radio test harness for openclaw-meshcore.
 *
 *   npx tsx radio-tests/meshcore/run.ts --config ~/openclaw-radio-tests/meshcore.json
 *
 * Flags:
 *   --config <file>     harness config (required)
 *   --dry-run           connect to the peer and run only the checks that transmit nothing
 *   --only a,b          run only these case ids (preflight always runs)
 *   --with cli,stress,ping   opt-in groups (see RUNBOOK)
 *   --list              print the cases and exit
 *
 * It runs as its own process next to the gateway. It never opens the
 * gateway's radios or port 18789, never edits config or state, and reads
 * gateway.log and the plugin's state files read-only.
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { PeerAirtimeGuard } from "../core/airtime-guard.js";
import { gatewayCall, readFeedResult } from "../core/feed.js";
import { readGatewayPid } from "../core/gateway-health.js";
import { GatewayLogTail } from "../core/log-tail.js";
import { ReplayLedger } from "../core/replay-ledger.js";
import { formatSummary, writeReport, type RunReport } from "../core/report.js";
import { runCases, type OptIn } from "../core/runner.js";
import { assertPeerIsNotGateway } from "../core/safety.js";
import { SafetyStop } from "../core/util.js";
import { ALL_CASES, SILENT_CASES, betweenCases, type McContext } from "./cases.js";
import { loadConfig } from "./config.js";
import { MeshcorePeer } from "./peer.js";

function parseArgs(argv: string[]): { config?: string; dryRun: boolean; only: string[]; optIns: Set<OptIn>; list: boolean } {
  const out = { config: undefined as string | undefined, dryRun: false, only: [] as string[], optIns: new Set<OptIn>(), list: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--config") out.config = argv[++i];
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--list") out.list = true;
    else if (a === "--only") out.only = (argv[++i] ?? "").split(",").filter(Boolean);
    else if (a === "--with") {
      for (const o of (argv[++i] ?? "").split(",").filter(Boolean)) {
        if (!["cli", "stress", "ping"].includes(o)) throw new Error(`unknown --with ${o}`);
        out.optIns.add(o as OptIn);
      }
    } else throw new Error(`unknown argument ${a}`);
  }
  return out;
}

function harnessCommit(): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.list) {
    for (const c of ALL_CASES) console.log(`${c.id.padEnd(20)} ${c.optIn ? `[--with ${c.optIn}] ` : ""}${c.title} (${c.covers.join(", ") || "-"})`);
    return 0;
  }
  if (!args.config) throw new Error("--config <file> is required");
  const cfg = loadConfig(args.config);
  const log = (line: string): void => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
  const abort = new AbortController();
  const onSignal = (): void => {
    log("interrupted: finishing the current wait, sending nothing more");
    abort.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  await assertPeerIsNotGateway({
    peer: cfg.peer,
    gatewayHosts: [cfg.gateway.host, ...cfg.forbidden.hosts],
    forbiddenSerialPaths: cfg.forbidden.serialPaths,
  });

  const tail = new GatewayLogTail(cfg.gateway.logFile);
  try {
    tail.open();
  } catch (err) {
    throw new Error(`cannot read gateway log ${cfg.gateway.logFile}: ${(err as Error).message}`);
  }
  const startedAt = new Date();
  const pid = await readGatewayPid(cfg.gateway.launchdLabel);
  log(`gateway: ${pid.note}`);

  const guard = new PeerAirtimeGuard({
    perRunMs: args.dryRun ? 0.001 : cfg.limits.peerTxSecondsPerRun * 1000,
    perHourMs: cfg.limits.peerTxSecondsPerHour * 1000,
    ledgerPath: join(cfg.workDir, "state", "meshcore-peer-airtime.json"),
  });
  const ledger = new ReplayLedger(join(cfg.workDir, "state", "meshcore-replay-ledger.json"));
  const peer = new MeshcorePeer(cfg.peer, guard, cfg.limits.maxFloodSends, log);
  peer.allowedDestination = cfg.gateway.publicKey;

  const ctx: McContext = {
    cfg,
    peer,
    tail,
    guard,
    ledger,
    signal: abort.signal,
    log,
    runStartedAt: startedAt.getTime(),
    gatewayPid: pid.pid,
    readFeed: async () => readFeedResult(await gatewayCall(cfg.openclawBin, "meshcore.dashboard.snapshot", { hours: 1 }), cfg.gateway.accountId),
    timeScale: 1,
    state: { answeredAt: [] },
  };

  let results: RunReport["results"] = [];
  let stopped: string | undefined;
  try {
    log(`connecting to peer ${cfg.peer.transport === "tcp" ? `${cfg.peer.host}:${cfg.peer.port}` : cfg.peer.serialPath}`);
    await peer.connect();
    log(`peer is ${peer.publicKeyHex!.slice(0, 12)} ("${peer.name}"); gateway radio is ${cfg.gateway.publicKey.slice(0, 12)}`);
    const troubleMark = tail.mark();
    const cases = args.dryRun ? SILENT_CASES : ALL_CASES;
    const run = await runCases(cases, ctx, {
      only: args.only,
      optIns: args.optIns,
      signal: abort.signal,
      log,
      betweenCases: () => betweenCases(ctx, troubleMark),
    });
    results = run.results;
    stopped = run.stopped;
  } catch (err) {
    stopped = err instanceof Error ? err.message : String(err);
    log(`${err instanceof SafetyStop ? "STOP" : "ERROR"} ${stopped}`);
  } finally {
    await peer.disconnect();
  }

  const after = await readGatewayPid(cfg.gateway.launchdLabel);
  if (pid.pid && after.pid !== pid.pid) {
    stopped = `${stopped ? `${stopped}; ` : ""}gateway process changed during the run (${pid.pid} -> ${after.pid ?? "none"})`;
  }
  const gatewayObservedMs = peer
    .textsFrom(cfg.gateway.publicKey, startedAt.getTime())
    .reduce((s, h) => s + peer.airtimeMs(Buffer.byteLength(h.text, "utf8")), 0);
  const report: RunReport = {
    plugin: "meshcore",
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    harnessCommit: harnessCommit(),
    peer: { key: peer.publicKeyHex?.slice(0, 12), name: peer.name, transport: cfg.peer.transport, floodSends: peer.floodSends },
    gateway: { key: cfg.gateway.publicKey.slice(0, 12), pidBefore: pid.pid, pidAfter: after.pid, logRotations: tail.rotations },
    airtime: { peerRunMs: guard.usedThisRunMs, peerHourMs: guard.usedThisHourMs(), gatewayObservedMs },
    stopped,
    siteWarning: results.find((r) => r.siteWarning)?.siteWarning,
    results,
  };
  const files = writeReport(join(cfg.workDir, "results"), report);
  console.log(`\n${formatSummary(report)}`);
  console.log(`Report: ${files.text}`);
  const failed = stopped !== undefined || results.some((r) => r.status === "FAIL");
  return failed ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  },
);
