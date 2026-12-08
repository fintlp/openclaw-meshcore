import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkDmReplayGuard,
  DM_REPLAY_FUTURE_CLAMP_MS,
  DM_REPLAY_MAX_CONTACTS,
  DM_REPLAY_WINDOW_MS,
  getDmReplayGuardPath,
  logDmReplayRefusal,
  resetDmReplayGuardForTests,
  setDmReplayGuardPathForTests,
} from "./dm-replay-guard.js";

const KEY_A = "aabbccdd1122" + "0".repeat(52);
const KEY_B = "bbccddeeff00" + "1".repeat(52);
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
const HOUR = 3_600_000;

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "meshcore-dm-replay-"));
  path = join(dir, "meshcore-dm-replay.json");
  setDmReplayGuardPathForTests(path);
  resetDmReplayGuardForTests();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function check(fullKey: string, senderTs: number, now = NOW, log?: (msg: string) => void) {
  return checkDmReplayGuard({ accountId: "default", fullKey, senderTs, now, log });
}

describe("dm replay guard: high-water mark", () => {
  it("admits the first DM and every newer one", () => {
    expect(check(KEY_A, NOW - 10 * HOUR).kind).toBe("admit");
    expect(check(KEY_A, NOW - 5 * HOUR).kind).toBe("admit");
    expect(check(KEY_A, NOW).kind).toBe("admit");
  });

  it("refuses a DM more than 24 h older than the newest admitted one", () => {
    check(KEY_A, NOW);
    const verdict = check(KEY_A, NOW - DM_REPLAY_WINDOW_MS - 1);
    expect(verdict).toEqual({ kind: "stale", senderTs: NOW - DM_REPLAY_WINDOW_MS - 1, mark: NOW });
  });

  it("admits a DM up to 24 h older (out-of-order delivery, retransmits)", () => {
    check(KEY_A, NOW);
    expect(check(KEY_A, NOW - DM_REPLAY_WINDOW_MS).kind).toBe("admit");
    expect(check(KEY_A, NOW).kind).toBe("admit");
  });

  it("does not lower the mark when an older DM is admitted", () => {
    check(KEY_A, NOW);
    check(KEY_A, NOW - 20 * HOUR);
    expect(check(KEY_A, NOW - 25 * HOUR).kind).toBe("stale");
  });

  it("keeps marks per contact", () => {
    check(KEY_A, NOW);
    expect(check(KEY_B, NOW - 30 * 24 * HOUR).kind).toBe("admit");
  });

  it("refuses a sender whose clock jumped back, until its clock is set again", () => {
    check(KEY_A, NOW);
    // Node rebooted without a clock source: firmware default 15 May 2024.
    const resetClock = 1_715_770_351_000;
    expect(check(KEY_A, resetClock, NOW + HOUR).kind).toBe("stale");
    expect(check(KEY_A, resetClock + 60_000, NOW + 2 * HOUR).kind).toBe("stale");
    // Clock set again: admitted at once.
    expect(check(KEY_A, NOW + 3 * HOUR, NOW + 3 * HOUR).kind).toBe("admit");
  });

  it("ignores invalid keys and timestamps (admit, no mark)", () => {
    expect(check("not-a-key", NOW).kind).toBe("admit");
    expect(check(KEY_A, Number.NaN).kind).toBe("admit");
    expect(existsSync(path)).toBe(false);
  });

  it("matches the full key case-insensitively", () => {
    check(KEY_A.toUpperCase(), NOW);
    expect(check(KEY_A, NOW - 25 * HOUR).kind).toBe("stale");
  });
});

describe("dm replay guard: forged far-future timestamps", () => {
  it("a far-future timestamp does not lock out a correctly clocked contact", () => {
    // A random MAC forgery carries a random timestamp, e.g. year 2100.
    const forged = Date.UTC(2100, 0, 1);
    expect(check(KEY_A, forged).kind).toBe("admit");
    expect(check(KEY_A, NOW).kind).toBe("admit");
    expect(check(KEY_A, NOW + HOUR, NOW + HOUR).kind).toBe("admit");
  });

  it("clamps the stored mark to gateway time plus the clamp", () => {
    check(KEY_A, Date.UTC(2100, 0, 1));
    const stored = JSON.parse(readFileSync(path, "utf8")) as {
      contacts: Record<string, { mark: number }>;
    };
    expect(stored.contacts[KEY_A]!.mark).toBe(NOW + DM_REPLAY_FUTURE_CLAMP_MS);
  });

  it("still refuses a replay older than the clamped mark", () => {
    check(KEY_A, Date.UTC(2100, 0, 1));
    expect(check(KEY_A, NOW - 30 * HOUR).kind).toBe("stale");
  });

  it("clamps a stored far-future mark on read (file written with a wrong clock)", () => {
    writeFileSync(
      path,
      JSON.stringify({ version: 1, contacts: { [KEY_A]: { mark: Date.UTC(2090, 0, 1), at: NOW } } }),
    );
    resetDmReplayGuardForTests();
    expect(check(KEY_A, NOW - 22 * HOUR).kind).toBe("admit");
    expect(check(KEY_A, NOW).kind).toBe("admit");
  });

  it("never refuses a contact within 23 h of gateway time", () => {
    check(KEY_A, Date.UTC(2100, 0, 1));
    expect(check(KEY_A, NOW - 23 * HOUR + 1).kind).toBe("admit");
  });
});

describe("dm replay guard: persistence", () => {
  it("survives a restart (reload from file)", () => {
    check(KEY_A, NOW);
    resetDmReplayGuardForTests();
    expect(check(KEY_A, NOW - 25 * HOUR).kind).toBe("stale");
  });

  it("writes the file with mode 0600 and leaves no temp file", () => {
    check(KEY_A, NOW);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(existsSync(path + ".tmp")).toBe(false);
  });

  it("writes only when the mark rises", () => {
    check(KEY_A, NOW);
    const first = readFileSync(path, "utf8");
    rmSync(path);
    check(KEY_A, NOW - HOUR);
    expect(existsSync(path)).toBe(false);
    check(KEY_A, NOW + 1);
    expect(readFileSync(path, "utf8")).not.toBe(first);
  });

  it("tolerates a corrupt file: logs once, starts empty, rewrites", () => {
    writeFileSync(path, "{not json");
    const log = vi.fn();
    expect(check(KEY_A, NOW - 25 * HOUR, NOW, log).kind).toBe("admit");
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]![0])).toContain("corrupt");
    const stored = JSON.parse(readFileSync(path, "utf8")) as { version: number };
    expect(stored.version).toBe(1);
  });

  it("tolerates a wrong shape and skips invalid entries", () => {
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        contacts: {
          [KEY_A]: { mark: NOW, at: NOW },
          "short": { mark: NOW, at: NOW },
          [KEY_B]: { mark: "x", at: NOW },
        },
      }),
    );
    expect(check(KEY_A, NOW - 25 * HOUR).kind).toBe("stale");
    expect(check(KEY_B, NOW - 25 * HOUR).kind).toBe("admit");
    writeFileSync(path, JSON.stringify([1, 2, 3]));
    resetDmReplayGuardForTests();
    const log = vi.fn();
    expect(check(KEY_A, NOW - 25 * HOUR, NOW, log).kind).toBe("admit");
    expect(log).toHaveBeenCalled();
  });

  it("ignores an oversized file", () => {
    writeFileSync(path, " ".repeat(1_048_577));
    const log = vi.fn();
    expect(check(KEY_A, NOW, NOW, log).kind).toBe("admit");
    expect(String(log.mock.calls[0]![0])).toContain("larger than");
  });

  it("keeps at most DM_REPLAY_MAX_CONTACTS contacts, evicting the least recently raised", () => {
    const key = (i: number) => i.toString(16).padStart(64, "0");
    for (let i = 1; i <= DM_REPLAY_MAX_CONTACTS + 5; i++) {
      check(key(i), NOW, NOW + i);
    }
    const stored = JSON.parse(readFileSync(path, "utf8")) as { contacts: Record<string, unknown> };
    expect(Object.keys(stored.contacts)).toHaveLength(DM_REPLAY_MAX_CONTACTS);
    expect(stored.contacts[key(1)]).toBeUndefined();
    expect(stored.contacts[key(DM_REPLAY_MAX_CONTACTS + 5)]).toBeDefined();
  });

  it("keeps working in memory when the file cannot be written; warns once", () => {
    // A directory where the file should be makes the rename fail.
    const blocked = join(dir, "blocked");
    setDmReplayGuardPathForTests(blocked);
    mkdirSync(blocked);
    const log = vi.fn();
    check(KEY_A, NOW, NOW, log);
    check(KEY_A, NOW + 1, NOW, log);
    // One "unreadable" line at load (EISDIR), one "write failed" line in all.
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines.filter((l) => l.includes("write failed"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("unreadable"))).toHaveLength(1);
    expect(check(KEY_A, NOW - 25 * HOUR, NOW, log).kind).toBe("stale");
  });
});

describe("dm replay guard: file naming", () => {
  it("uses the plain name for the default account and a scoped name otherwise", () => {
    setDmReplayGuardPathForTests(undefined);
    expect(getDmReplayGuardPath("default")).toMatch(/meshcore-dm-replay\.json$/);
    expect(getDmReplayGuardPath("work")).toMatch(/meshcore-dm-replay\.work\.json$/);
  });
});

describe("dm replay guard: refusal log line", () => {
  it("explains replay and clock-jumped-back, and is throttled per contact", () => {
    const log = vi.fn();
    const verdict = { senderTs: NOW - 3 * 24 * HOUR, mark: NOW };
    logDmReplayRefusal({ log, accountId: "default", fingerprint: "!aabbccdd1122", verdict, now: NOW });
    logDmReplayRefusal({ log, accountId: "default", fingerprint: "!aabbccdd1122", verdict, now: NOW + 1_000 });
    logDmReplayRefusal({ log, accountId: "default", fingerprint: "!bbccddeeff00", verdict, now: NOW + 2_000 });
    logDmReplayRefusal({ log, accountId: "default", fingerprint: "!aabbccdd1122", verdict, now: NOW + 61_000 });
    expect(log).toHaveBeenCalledTimes(3);
    const line = String(log.mock.calls[0]![0]);
    expect(line).toContain("meshcore: dm-replay-refused account=default fingerprint=!aabbccdd1122");
    expect(line).toContain("behind=3 days");
    expect(line).toContain("replay");
    expect(line).toContain("clock jumped back");
    expect(line).toContain("until its clock is set correctly");
    expect(line).not.toContain(String.fromCharCode(0x2014));
    expect(String(log.mock.calls[2]![0])).toContain("suppressed=1");
  });
});
