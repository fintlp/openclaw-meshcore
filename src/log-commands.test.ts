import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendGroupAlert, setGroupAlertFeedPathForTests } from "./group-alerts.js";
import {
  appendGroupLogEntry,
  readGroupLogEntries,
  resetGroupLogStateForTests,
  setGroupLogPathForTests,
} from "./group-log.js";
import { handleLogClear, LOG_CLEAR_COMMAND, parseLogClearArgs, registerLogCommands } from "./log-commands.js";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-15T12:00:00.000Z");

const owner = (args?: string) => ({
  channel: "telegram",
  senderId: "100000001",
  isAuthorizedSender: true,
  senderIsOwner: true,
  args,
  config: {},
});

function log(text: string, at: number) {
  appendGroupLogEntry({ ts: new Date(at).toISOString(), channel: "channel:0", text }, undefined, undefined, NOW);
}

describe("/meshcore_log_clear", () => {
  let feed: string;
  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "meshcore-log-cmd-"));
    setGroupLogPathForTests(join(dir, "group-log.jsonl"));
    feed = join(dir, "alerts.jsonl");
    setGroupAlertFeedPathForTests(feed);
  });
  afterEach(() => {
    resetGroupLogStateForTests();
    setGroupAlertFeedPathForTests(undefined);
  });

  it("registers one owner command", () => {
    const registerCommand = vi.fn();
    registerLogCommands({ registerCommand });
    expect(registerCommand).toHaveBeenCalledWith(
      expect.objectContaining({ name: LOG_CLEAR_COMMAND, requireAuth: true, acceptsArgs: true, requiredScopes: ["operator.admin"] }),
    );
    expect(() => registerLogCommands({})).not.toThrow();
  });

  it("parses until, a bare time, all, status and junk", () => {
    expect(parseLogClearArgs()).toEqual({ kind: "status" });
    expect(parseLogClearArgs(" ALL ")).toEqual({ kind: "all" });
    expect(parseLogClearArgs("until 2026-12-15T10:00:00Z")).toEqual({ kind: "until", untilMs: NOW - 2 * HOUR });
    expect(parseLogClearArgs("2026-12-15T10:00Z")).toEqual({ kind: "until", untilMs: NOW - 2 * HOUR });
    // No offset means UTC, never the gateway's local time zone.
    expect(parseLogClearArgs("until 2026-12-15T10:00")).toEqual({ kind: "until", untilMs: NOW - 2 * HOUR });
    expect(parseLogClearArgs("until 2026-12-15T11:00:00+01:00")).toEqual({ kind: "until", untilMs: NOW - 2 * HOUR });
    expect(parseLogClearArgs("until yesterday")).toEqual({ kind: "invalid" });
    expect(parseLogClearArgs("everything now")).toEqual({ kind: "invalid" });
  });

  it("refuses non-owners and mesh senders without touching the log", async () => {
    log("keep me", NOW);
    const notOwner = await handleLogClear({ ...owner("all"), senderIsOwner: false });
    expect(notOwner.text).toContain("Only the owner");
    const mesh = await handleLogClear({ ...owner("all"), channel: "meshcore" });
    expect(mesh.text).toContain("Only the owner");
    expect(readGroupLogEntries()).toHaveLength(1);
  });

  it("shows the status without changes", async () => {
    log("one", NOW - HOUR);
    log("two", NOW);
    const res = await handleLogClear(owner());
    expect(res.text).toContain("holds 2 messages");
    expect(res.text).toContain("2026-12-15 11:00 UTC");
    expect(readGroupLogEntries()).toHaveLength(2);
  });

  it("clears up to a time, and the alert feed with it", async () => {
    log("one", NOW - 2 * HOUR);
    log("two", NOW);
    appendGroupAlert({ ts: new Date(NOW).toISOString(), channel: "channel:0", keywords: ["two"], text: "two" });
    const res = await handleLogClear(owner("until 2026-12-15T11:00:00Z"));
    expect(res.text).toContain("Deleted 1 message");
    expect(res.text).toContain("1 newer kept");
    expect(readGroupLogEntries().map((e) => e.text)).toEqual(["two"]);
    expect(existsSync(feed)).toBe(false);
  });

  it("clears everything with all, and deletes nothing on bad input", async () => {
    log("one", NOW);
    expect((await handleLogClear(owner("until someday"))).text).toContain("Nothing was deleted");
    expect(readGroupLogEntries()).toHaveLength(1);
    expect((await handleLogClear(owner("all"))).text).toContain("Deleted 1 message");
    expect(readGroupLogEntries()).toEqual([]);
  });

  it("accepts the operator from the Control UI or terminal UI (admin scope, no sender id)", async () => {
    const res = await handleLogClear({
      channel: "webchat",
      isAuthorizedSender: true,
      gatewayClientScopes: ["operator.admin", "operator.read"],
      config: {},
    });
    expect(res.text).toMatch(/group log is empty|holds/);
  });

  it("refuses a Gateway client without the admin scope, and any mesh channel even with it", async () => {
    const readOnly = await handleLogClear({ channel: "webchat", isAuthorizedSender: true, gatewayClientScopes: ["operator.read"], config: {} });
    expect(readOnly.text).toContain("Only the owner");
    const mesh = await handleLogClear({ channel: "meshcore", isAuthorizedSender: true, gatewayClientScopes: ["operator.admin"], config: {} });
    expect(mesh.text).toContain("Only the owner");
  });
});
