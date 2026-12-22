/**
 * Unattended runs. launchd starts `auto.ts` every 30 minutes; this file
 * decides whether anything is due. Usually nothing is.
 *
 *  - Once after every plugin update: the full run.
 *  - Once more a day later: only the replay-24h case, which needs a DM that
 *    is more than 24 hours old.
 *
 * A run that was stopped (radio not reachable, gateway restarted) or got no
 * answer to its first DM is tried again, three times in all and at most once
 * per hour. A FAIL is a result
 * and is reported, not repeated.
 */
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RunReport } from "./report.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
/** Let an update and the restarts around it finish first. */
export const SETTLE_MS = 30 * MIN;
export const RETRY_MS = HOUR;
export const MAX_ATTEMPTS = 3;
export const REPLAY_AFTER_MS = 25 * HOUR;
/** The gateway forgets old messages after a while; a replay later than this proves nothing. */
export const REPLAY_LATEST_MS = 28 * 24 * HOUR;

export type Phase = "full" | "replay";

export type AutoState = {
  version?: string;
  /** End of the completed full run for this version. */
  fullDoneAt?: number;
  replayDoneAt?: number;
  attempts: number;
  lastAttemptAt?: number;
  /** Messages the owner has not received yet. */
  pending: string[];
};

export type Decision = { run: Phase; version: string } | { run: undefined; reason: string };

export function emptyState(): AutoState {
  return { attempts: 0, pending: [] };
}

export function decide(state: AutoState, installed: { version: string; since: number } | undefined, now: number): Decision {
  if (!installed) return { run: undefined, reason: "the plugin is not installed" };
  const settling = now - installed.since < SETTLE_MS;
  if (state.version !== installed.version) {
    return settling ? { run: undefined, reason: `${installed.version} was installed less than 30 minutes ago` } : { run: "full", version: installed.version };
  }
  const phase: Phase = state.fullDoneAt === undefined ? "full" : "replay";
  if (phase === "replay") {
    if (state.replayDoneAt !== undefined) return { run: undefined, reason: `${installed.version} is tested` };
    const age = now - state.fullDoneAt!;
    if (age < REPLAY_AFTER_MS) return { run: undefined, reason: `the replay check is due ${new Date(state.fullDoneAt! + REPLAY_AFTER_MS).toISOString()}` };
    if (age > REPLAY_LATEST_MS) return { run: undefined, reason: "the recorded DM is too old for the replay check" };
  }
  if (settling) return { run: undefined, reason: "the plugin was installed again less than 30 minutes ago" };
  if (state.attempts >= MAX_ATTEMPTS) return { run: undefined, reason: `gave up after ${MAX_ATTEMPTS} stopped runs` };
  if (state.lastAttemptAt !== undefined && now - state.lastAttemptAt < RETRY_MS) return { run: undefined, reason: "waiting an hour before the next try" };
  return { run: phase, version: installed.version };
}

/** The first DM is what all other cases build on. Without an answer to it, the run says little and is tried again. */
function firstDm(report: RunReport): RunReport["results"][number] | undefined {
  return report.results.find((r) => r.id === "dm" || r.id === "dm-pki");
}

function conclusive(phase: Phase, report: RunReport | undefined): boolean {
  if (!report || report.stopped !== undefined) return false;
  return phase === "replay" || ["PASS", "FAIL"].includes(firstDm(report)?.status ?? "");
}

/** Count the attempt before the run starts, so a crash cannot loop. */
export function beginAttempt(state: AutoState, version: string, now: number): AutoState {
  const same = state.version === version;
  return { ...(same ? state : { ...emptyState(), pending: state.pending }), version, attempts: (same ? state.attempts : 0) + 1, lastAttemptAt: now };
}

export function finishAttempt(state: AutoState, phase: Phase, report: RunReport | undefined, now: number): AutoState {
  if (!conclusive(phase, report) && !(report && report.stopped === undefined && state.attempts >= MAX_ATTEMPTS)) return state;
  const done = phase === "full" ? { fullDoneAt: now } : { replayDoneAt: now };
  return { ...state, ...done, attempts: 0, lastAttemptAt: undefined };
}

/** One short message, or undefined when there is nothing the owner needs to know yet. */
export function summaryLine(plugin: string, version: string, phase: Phase, report: RunReport | undefined, attempts: number): string | undefined {
  const what = `Radio test ${plugin} ${version}${phase === "replay" ? " (24 h replay)" : ""}`;
  if (!conclusive(phase, report) && attempts < MAX_ATTEMPTS) return undefined;
  if (!report || report.stopped !== undefined) {
    return `${what}: could not run, ${MAX_ATTEMPTS} tries. Last reason: ${(report?.stopped ?? "no report was written").slice(0, 200)}`;
  }
  const count = (s: string): number => report.results.filter((r) => r.status === s).length;
  if (phase === "replay" && count("PASS") + count("FAIL") + count("INCONCLUSIVE") <= 1) return undefined; // preflight only
  const lines = [`${what}: ${count("PASS")} passed, ${count("FAIL")} failed, ${count("INCONCLUSIVE")} unclear, ${count("SKIP")} skipped.`];
  for (const r of report.results) if (r.status === "FAIL") lines.push(`Failed: ${r.id}, ${r.summary}`.slice(0, 200));
  const dm = firstDm(report);
  if (dm?.status === "INCONCLUSIVE") lines.push(`No answer to the first DM: ${dm.summary}`.slice(0, 250));
  if (report.siteWarning) lines.push(`Note: ${report.siteWarning}`);
  return lines.join("\n");
}

export function installedPlugin(packageJson: string): { version: string; since: number } | undefined {
  try {
    const version = (JSON.parse(readFileSync(packageJson, "utf8")) as { version?: unknown }).version;
    // ctime, not mtime: unpacking a release can keep the file's old modification time.
    return typeof version === "string" ? { version, since: statSync(packageJson).ctimeMs } : undefined;
  } catch {
    return undefined;
  }
}

/** A damaged state file must not start runs over and over, so it is an error, not a fresh start. */
export function readState(path: string): AutoState {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
    throw err;
  }
  const doc = JSON.parse(text) as AutoState;
  if (!doc || typeof doc !== "object" || typeof doc.attempts !== "number" || !Array.isArray(doc.pending)) throw new Error(`unexpected content in ${path}`);
  return doc;
}

export function writeState(path: string, state: AutoState): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Left behind by a run that was killed. No run takes 3 hours, and a process id can be in use again after a reboot. */
function abandoned(path: string): boolean {
  try {
    const age = Date.now() - statSync(path).mtimeMs;
    const pid = Number(readFileSync(path, "utf8"));
    return age > 3 * HOUR || (pid > 0 ? !alive(pid) : age > 5 * MIN);
  } catch {
    return true;
  }
}

/** One suite at a time, across both plugins. Returns the release function, or undefined when a run is going on. */
export function takeLock(path: string): (() => void) | undefined {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(path, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (!abandoned(path)) return undefined;
      rmSync(path, { force: true });
    }
  }
  return undefined;
}

export function autoPaths(workDir: string, plugin: string): { state: string; lock: string; off: string } {
  const dir = join(workDir, "state");
  return { state: join(dir, `auto-${plugin}.json`), lock: join(dir, "auto.lock"), off: join(dir, "auto.off") };
}
