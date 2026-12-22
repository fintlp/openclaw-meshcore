/**
 * The unattended run itself: decide, take the lock, start the normal harness
 * as a child process, keep the result, tell the owner. See auto.ts for when a
 * run is due.
 *
 *   npx tsx radio-tests/<plugin>/auto.ts --config <file> [--check]
 *
 * --check prints what would happen and does nothing.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { autoPaths, beginAttempt, decide, finishAttempt, installedPlugin, readState, summaryLine, takeLock, writeState, type AutoState, type Phase } from "./auto.js";
import { openclawMessageSend, type CliResult } from "./gateway-cli.js";
import { readGatewayPid, type GatewayPid } from "./gateway-health.js";
import type { RunReport } from "./report.js";

export type AutoConfig = {
  gateway: { launchdLabel: string };
  auto: { with: string[]; pluginDir: string; notify?: { channel: string; target: string; account?: string } };
  openclawBin: string;
  workDir: string;
};

export type AutoDeps = {
  now: () => number;
  gatewayPid: (label: string) => Promise<GatewayPid>;
  runSuite: (args: string[]) => Promise<RunReport | undefined>;
  send: (message: string) => Promise<CliResult>;
  log: (line: string) => void;
};

const MAX_RUN_MS = 90 * 60_000;
const KILL_AFTER_MS = 5 * 60_000;
const MAX_PENDING = 5;

/** Runs the harness in its own process, so nothing it does can harm the bookkeeping here. */
export function runSuiteProcess(script: string, args: string[]): Promise<RunReport | undefined> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...process.execArgv, script, ...args], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      process.stdout.write(chunk);
      out = (out + chunk.toString("utf8")).slice(-100_000);
    });
    // SIGTERM makes the harness stop sending and write its report.
    const term = setTimeout(() => child.kill("SIGTERM"), MAX_RUN_MS);
    const kill = setTimeout(() => child.kill("SIGKILL"), MAX_RUN_MS + KILL_AFTER_MS);
    const done = (): void => {
      clearTimeout(term);
      clearTimeout(kill);
      const path = /^Report: (.+)\.txt$/m.exec(out)?.[1];
      try {
        resolve(path ? (JSON.parse(readFileSync(`${path}.json`, "utf8")) as RunReport) : undefined);
      } catch {
        resolve(undefined);
      }
    };
    child.on("error", done);
    child.on("close", done);
  });
}

/** Unsent messages stay in the state file and go out on a later start. */
async function flush(state: AutoState, deps: AutoDeps): Promise<AutoState> {
  const pending = [...state.pending];
  while (pending.length > 0) {
    const res = await deps.send(pending[0]!);
    if (res.code !== 0) {
      deps.log(`message not sent, will try again: ${res.stderr.trim().slice(0, 200)}`);
      break;
    }
    pending.shift();
  }
  return { ...state, pending };
}

export async function autoOnce(plugin: string, configPath: string, cfg: AutoConfig, deps: AutoDeps, check = false): Promise<void> {
  const paths = autoPaths(cfg.workDir, plugin);
  const say = check ? deps.log : (): void => undefined; // silent while nothing is due
  if (existsSync(paths.off)) return say(`switched off by ${paths.off}`);
  const packageJson = join(cfg.auto.pluginDir, "package.json");
  if (check) {
    const d = decide(readState(paths.state), installedPlugin(packageJson), deps.now());
    return say(d.run ? `due: ${d.run} run for ${plugin} ${d.version}` : `nothing due: ${d.reason}`);
  }
  const release = takeLock(paths.lock);
  if (!release) return;
  try {
    let state = readState(paths.state);
    if (state.pending.length > 0) {
      state = await flush(state, deps);
      writeState(paths.state, state);
    }
    const decision = decide(state, installedPlugin(packageJson), deps.now());
    if (!decision.run) return;
    const pid = await deps.gatewayPid(cfg.gateway.launchdLabel);
    if (!pid.pid) return deps.log(`a ${decision.run} run is due, but the gateway is not running (${pid.note})`);
    const phase: Phase = decision.run;
    deps.log(`starting the ${phase} run for ${plugin} ${decision.version}`);
    state = beginAttempt(state, decision.version, deps.now());
    writeState(paths.state, state);
    const args = ["--config", configPath];
    if (phase === "replay") args.push("--only", "replay-24h");
    else if (cfg.auto.with.length > 0) args.push("--with", cfg.auto.with.join(","));
    const report = await deps.runSuite(args);
    const line = summaryLine(plugin, decision.version, phase, report, state.attempts);
    state = finishAttempt(state, phase, report, deps.now());
    if (line) {
      deps.log(line);
      if (cfg.auto.notify) state = { ...state, pending: [...state.pending, line].slice(-MAX_PENDING) };
    }
    writeState(paths.state, state);
    state = await flush(state, deps);
    writeState(paths.state, state);
  } finally {
    release();
  }
}

export async function autoMain(plugin: string, runScript: string, loadConfig: (path: string) => AutoConfig): Promise<number> {
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--config");
  const configPath = at >= 0 ? argv[at + 1] : undefined;
  if (!configPath) {
    console.error("--config <file> is required");
    return 2;
  }
  const cfg = loadConfig(configPath);
  await autoOnce(plugin, configPath, cfg, {
    now: () => Date.now(),
    gatewayPid: readGatewayPid,
    runSuite: (args) => runSuiteProcess(runScript, args),
    send: (message) => openclawMessageSend({ bin: cfg.openclawBin, ...cfg.auto.notify!, message }),
    log: (line) => console.log(`${new Date().toISOString().slice(0, 19)}Z ${line}`),
  }, argv.includes("--check"));
  return 0;
}
