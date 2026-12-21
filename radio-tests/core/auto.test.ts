import { existsSync, mkdirSync, mkdtempSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_ATTEMPTS, REPLAY_AFTER_MS, REPLAY_LATEST_MS, RETRY_MS, SETTLE_MS, autoPaths, beginAttempt, decide, emptyState, finishAttempt, readState, summaryLine, takeLock } from "./auto.js";
import { autoOnce, runSuiteProcess, type AutoConfig, type AutoDeps } from "./auto-run.js";
import type { RunReport } from "./report.js";
import type { Status } from "./runner.js";

const NOW = Date.UTC(2026, 0, 10);
const HOUR = 3_600_000;
const plugin = { version: "2026.1.2", since: NOW - SETTLE_MS };

function report(statuses: Record<string, Status>, extra: Partial<RunReport> = {}): RunReport {
  return {
    plugin: "x", startedAt: "", finishedAt: "", peer: {}, gateway: {}, airtime: { peerRunMs: 0, peerHourMs: 0, gatewayObservedMs: 0 },
    results: Object.entries(statuses).map(([id, status]) => ({ id, status, title: id, covers: [], summary: `${id} summary`, startedAt: "", durationMs: 0 })),
    ...extra,
  };
}

const good = report({ preflight: "PASS", dm: "PASS", ping: "SKIP" });

describe("when an unattended run is due", () => {
  it("runs once per plugin version, a day later the replay check, then nothing", () => {
    expect(decide(emptyState(), undefined, NOW)).toMatchObject({ run: undefined });
    expect(decide(emptyState(), { ...plugin, since: NOW - 60_000 }, NOW)).toMatchObject({ run: undefined, reason: expect.stringContaining("30 minutes") });
    expect(decide(emptyState(), plugin, NOW)).toEqual({ run: "full", version: "2026.1.2" });

    let s = finishAttempt(beginAttempt(emptyState(), "2026.1.2", NOW), "full", good, NOW);
    expect(decide(s, plugin, NOW + HOUR)).toMatchObject({ run: undefined });
    expect(decide(s, plugin, NOW + REPLAY_AFTER_MS)).toMatchObject({ run: "replay" });
    expect(decide(s, plugin, NOW + REPLAY_LATEST_MS + HOUR)).toMatchObject({ run: undefined });

    const later = NOW + REPLAY_AFTER_MS;
    s = finishAttempt(beginAttempt(s, "2026.1.2", later), "replay", report({ preflight: "PASS", "replay-24h": "PASS" }), later);
    expect(decide(s, plugin, later + 300 * HOUR)).toMatchObject({ run: undefined, reason: expect.stringContaining("is tested") });
    expect(decide(s, { version: "2026.1.3", since: later }, later + SETTLE_MS)).toEqual({ run: "full", version: "2026.1.3" });
  });

  it("tries a stopped or unanswered run again, an hour apart and three times at most", () => {
    for (const bad of [undefined, report({}, { stopped: "no radio" }), report({ dm: "INCONCLUSIVE" })]) {
      let s = emptyState();
      let now = NOW;
      let runs = 0;
      for (let tick = 0; tick < 40; tick++, now += SETTLE_MS) {
        const d = decide(s, plugin, now);
        if (!d.run || d.run === "replay") continue;
        runs += 1;
        s = finishAttempt(beginAttempt(s, d.version, now), d.run, bad, now);
        expect(decide(s, plugin, now + RETRY_MS - 1).run).toBeUndefined();
      }
      expect(runs).toBe(MAX_ATTEMPTS);
    }
  });

  it("does not repeat a FAIL", () => {
    const s = finishAttempt(beginAttempt(emptyState(), "2026.1.2", NOW), "full", report({ dm: "PASS", chunking: "FAIL" }), NOW);
    expect(decide(s, plugin, NOW + 2 * HOUR).run).toBeUndefined();
  });

  it("keeps unsent messages when a new version arrives", () => {
    const s = beginAttempt({ version: "2026.1.2", attempts: 3, fullDoneAt: 1, pending: ["old"] }, "2026.1.3", NOW);
    expect(s).toEqual({ version: "2026.1.3", attempts: 1, lastAttemptAt: NOW, pending: ["old"] });
  });
});

describe("what the owner is told", () => {
  it("gives counts, failures and the site warning, and stays quiet between tries", () => {
    const line = summaryLine("meshx", "2026.1.2", "full", report({ dm: "PASS", chunking: "FAIL" }, { siteWarning: "poor reception" }), 1)!;
    expect(line).toBe("Radio test meshx 2026.1.2: 1 passed, 1 failed, 0 unclear, 0 skipped.\nFailed: chunking, chunking summary\nNote: poor reception");
    expect(summaryLine("meshx", "1", "full", report({}, { stopped: "no radio" }), 1)).toBeUndefined();
    expect(summaryLine("meshx", "1", "full", report({}, { stopped: "no radio" }), MAX_ATTEMPTS)).toContain("no radio");
    expect(summaryLine("meshx", "1", "full", report({ dm: "INCONCLUSIVE" }), 1)).toBeUndefined();
    expect(summaryLine("meshx", "1", "full", report({ dm: "INCONCLUSIVE" }), MAX_ATTEMPTS)).toContain("No answer to the first DM: dm summary");
    expect(summaryLine("meshx", "1", "replay", report({ preflight: "PASS", "replay-24h": "SKIP" }), 1)).toBeUndefined();
  });
});

describe("state file and lock", () => {
  const dir = (): string => mkdtempSync(join(tmpdir(), "radio-auto-"));

  it("refuses a damaged state file instead of starting over", () => {
    const path = join(dir(), "s.json");
    expect(readState(path)).toEqual(emptyState());
    writeFileSync(path, "{half");
    expect(() => readState(path)).toThrow();
    writeFileSync(path, "{}");
    expect(() => readState(path)).toThrow(/unexpected content/);
  });

  it("lets one run in and clears a lock whose process is gone", () => {
    const path = join(dir(), "state", "auto.lock");
    const release = takeLock(path)!;
    expect(takeLock(path)).toBeUndefined();
    release();
    writeFileSync(path, "999999999");
    expect(takeLock(path)).toBeTypeOf("function");
    writeFileSync(path, "");
    expect(takeLock(path)).toBeUndefined(); // just being written
    writeFileSync(path, String(process.pid));
    utimesSync(path, new Date(Date.now() - 4 * HOUR), new Date(Date.now() - 4 * HOUR));
    expect(takeLock(path)).toBeTypeOf("function"); // the process id is in use again after a reboot
  });
});

describe("one start of the LaunchAgent", () => {
  function setup(over: Partial<AutoDeps> = {}, notify = true) {
    const work = mkdtempSync(join(tmpdir(), "radio-auto-"));
    const pluginDir = join(work, "plugin");
    mkdirSync(pluginDir);
    writeFileSync(join(pluginDir, "package.json"), JSON.stringify({ version: "2026.1.2" }));
    const cfg: AutoConfig = { gateway: { launchdLabel: "x" }, auto: { with: ["cli"], pluginDir, ...(notify ? { notify: { channel: "telegram", target: "1" } } : {}) }, openclawBin: "x", workDir: work };
    const seen = { runs: [] as string[][], sent: [] as string[], log: [] as string[] };
    let now = Date.now() + SETTLE_MS + 1000;
    const deps: AutoDeps = {
      now: () => now,
      gatewayPid: async () => ({ pid: 1, note: "" }),
      runSuite: async (args) => (seen.runs.push(args), good),
      send: async (m) => (seen.sent.push(m), { code: 0, stdout: "", stderr: "" }),
      log: (l) => void seen.log.push(l),
      ...over,
    };
    return { work, cfg, deps, seen, go: (check = false) => autoOnce("meshx", "/c.json", cfg, deps, check), wait: (ms: number) => void (now += ms) };
  }

  it("runs, tells the owner once, and a day later runs only the replay case", async () => {
    const s = setup();
    await s.go();
    await s.go();
    expect(s.seen.runs).toEqual([["--config", "/c.json", "--with", "cli"]]);
    expect(s.seen.sent).toEqual(["Radio test meshx 2026.1.2: 2 passed, 0 failed, 0 unclear, 1 skipped."]);
    s.wait(REPLAY_AFTER_MS);
    await s.go();
    expect(s.seen.runs[1]).toEqual(["--config", "/c.json", "--only", "replay-24h"]);
    expect(statSync(autoPaths(s.work, "meshx").state).mode & 0o777).toBe(0o600);
    expect(existsSync(autoPaths(s.work, "meshx").lock)).toBe(false);
  });

  it("does nothing with --check, when switched off, or while the other suite runs", async () => {
    const s = setup();
    await s.go(true);
    expect(s.seen.log).toEqual(["due: full run for meshx 2026.1.2"]);
    const release = takeLock(autoPaths(s.work, "meshx").lock)!;
    await s.go();
    release();
    writeFileSync(autoPaths(s.work, "meshx").off, "");
    await s.go();
    expect(s.seen.runs).toEqual([]);
  });

  it("waits for the gateway without using up a try", async () => {
    const s = setup({ gatewayPid: async () => ({ note: "not running" }) });
    await s.go();
    expect(s.seen.runs).toEqual([]);
    expect(existsSync(autoPaths(s.work, "meshx").state)).toBe(false);
  });

  it("keeps a message that could not be sent and sends it on the next start", async () => {
    let up = false;
    const sent: string[] = [];
    const s = setup({ send: async (m) => (up ? (sent.push(m), { code: 0, stdout: "", stderr: "" }) : { code: 1, stdout: "", stderr: "gateway down" }) });
    await s.go();
    expect(readState(autoPaths(s.work, "meshx").state).pending).toHaveLength(1);
    up = true;
    await s.go();
    await s.go();
    expect(sent).toHaveLength(1);
    expect(s.seen.runs).toHaveLength(1);
  });

  it("without notify it only writes the log and the state", async () => {
    const s = setup({}, false);
    await s.go();
    expect(s.seen.sent).toEqual([]);
    expect(readState(autoPaths(s.work, "meshx").state)).toMatchObject({ pending: [], fullDoneAt: expect.any(Number) });
  });

  it("counts the try before the run, so a crash cannot loop", async () => {
    const s = setup({ runSuite: async () => { throw new Error("crash"); } });
    await expect(s.go()).rejects.toThrow("crash");
    expect(readState(autoPaths(s.work, "meshx").state)).toMatchObject({ attempts: 1 });
    expect(existsSync(autoPaths(s.work, "meshx").lock)).toBe(false);
  });

  it("reads the report the harness names, also after a failed run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "radio-auto-"));
    const script = join(dir, "fake.mjs");
    writeFileSync(join(dir, "r.json"), JSON.stringify(good));
    writeFileSync(script, `console.log("Report: ${join(dir, "r.txt")}"); process.exit(process.argv[2] === "--config" ? 1 : 2);`);
    expect(await runSuiteProcess(script, ["--config"])).toEqual(good);
    writeFileSync(script, "process.exit(2)");
    expect(await runSuiteProcess(script, [])).toBeUndefined();
  });
});
