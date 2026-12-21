import { beforeEach, describe, expect, it } from "vitest";
import {
  hasRecentDm,
  recordRecentDm,
  RECENT_DM_MAX_ENTRIES,
  RECENT_DM_MAX_PER_SENDER,
  RECENT_DM_RETENTION_MS,
  resetRecentDmsForTests,
} from "./recent-dm.js";

const NOW = 1_800_000_000_000;

describe("recent-DM history (B-49 fallback)", () => {
  beforeEach(() => resetRecentDmsForTests());

  it("remembers a key per account", () => {
    recordRecentDm({ accountId: "a", dedupeKey: "k1", senderNodeId: "!s", nowMs: NOW });
    expect(hasRecentDm({ accountId: "a", dedupeKey: "k1", nowMs: NOW + 1 })).toBe(true);
    expect(hasRecentDm({ accountId: "b", dedupeKey: "k1", nowMs: NOW + 1 })).toBe(false);
    expect(hasRecentDm({ accountId: "a", dedupeKey: "k2", nowMs: NOW + 1 })).toBe(false);
  });

  it("forgets entries after the retention window", () => {
    recordRecentDm({ accountId: "a", dedupeKey: "k1", senderNodeId: "!s", nowMs: NOW });
    expect(hasRecentDm({ accountId: "a", dedupeKey: "k1", nowMs: NOW + RECENT_DM_RETENTION_MS - 1 })).toBe(true);
    expect(hasRecentDm({ accountId: "a", dedupeKey: "k1", nowMs: NOW + RECENT_DM_RETENTION_MS + 1 })).toBe(false);
  });

  it("caps entries per sender, oldest first", () => {
    for (let i = 0; i <= RECENT_DM_MAX_PER_SENDER; i += 1) {
      recordRecentDm({ accountId: "a", dedupeKey: `k${i}`, senderNodeId: "!s", nowMs: NOW + i });
    }
    expect(hasRecentDm({ accountId: "a", dedupeKey: "k0", nowMs: NOW + 2000 })).toBe(false);
    expect(hasRecentDm({ accountId: "a", dedupeKey: `k${RECENT_DM_MAX_PER_SENDER}`, nowMs: NOW + 2000 })).toBe(true);
  });

  it("caps entries per account, oldest first", () => {
    for (let i = 0; i <= RECENT_DM_MAX_ENTRIES; i += 1) {
      recordRecentDm({ accountId: "a", dedupeKey: `k${i}`, senderNodeId: `!s${i % 50}`, nowMs: NOW + i });
    }
    expect(hasRecentDm({ accountId: "a", dedupeKey: "k0", nowMs: NOW + 20_000 })).toBe(false);
    expect(hasRecentDm({ accountId: "a", dedupeKey: `k${RECENT_DM_MAX_ENTRIES}`, nowMs: NOW + 20_000 })).toBe(true);
  });
});
