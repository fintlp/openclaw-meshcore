import { describe, expect, it } from "vitest";
import {
  chargeInboundTurn,
  DEFAULT_TURN_BUDGET,
  resolveTurnBudget,
  trackedSenderCountForTests,
  type ResolvedTurnBudget,
} from "./turn-budget.js";

const T0 = 1_000_000;
const budget: ResolvedTurnBudget = { enabled: true, perSender: 3, perAccount: 5, windowMs: 60_000 };

function charge(sender: string, now: number, b: ResolvedTurnBudget = budget, accountId = "default") {
  return chargeInboundTurn({ accountId, senderKey: sender, budget: b, now });
}

describe("inbound turn budget", () => {
  it("defaults: on, 10 per sender, 30 per account, 10 minutes", () => {
    expect(DEFAULT_TURN_BUDGET).toEqual({ enabled: true, perSender: 10, perAccount: 30, windowMs: 600_000 });
    expect(resolveTurnBudget()).toEqual(DEFAULT_TURN_BUDGET);
    expect(resolveTurnBudget({ perSender: 4 })).toEqual({ ...DEFAULT_TURN_BUDGET, perSender: 4 });
  });

  it("allows up to perSender turns, then drops that sender with a retry hint", () => {
    for (let i = 0; i < 3; i++) {
      expect(charge("a", T0 + i).allowed).toBe(true);
    }
    const drop = charge("a", T0 + 10);
    expect(drop).toEqual({ allowed: false, scope: "sender", retryAfterMs: 60_000 - 10, log: true });
    // Another sender is unaffected.
    expect(charge("b", T0 + 11).allowed).toBe(true);
  });

  it("logs only the first drop per sender and window", () => {
    for (let i = 0; i < 3; i++) charge("a", T0);
    expect(charge("a", T0 + 1)).toMatchObject({ allowed: false, log: true });
    expect(charge("a", T0 + 2)).toMatchObject({ allowed: false, log: false });
    expect(charge("a", T0 + 3)).toMatchObject({ allowed: false, log: false });
  });

  it("a dropped turn is not charged", () => {
    for (let i = 0; i < 3; i++) charge("a", T0);
    for (let i = 0; i < 20; i++) charge("a", T0 + 1 + i);
    // Only the three admitted turns count against the account budget.
    expect(charge("b", T0 + 30).allowed).toBe(true);
    expect(charge("c", T0 + 31).allowed).toBe(true);
    expect(charge("d", T0 + 32)).toMatchObject({ allowed: false, scope: "account" });
  });

  it("caps the account across senders", () => {
    for (const s of ["a", "b", "c", "d", "e"]) {
      expect(charge(s, T0).allowed).toBe(true);
    }
    expect(charge("f", T0 + 1)).toMatchObject({ allowed: false, scope: "account" });
  });

  it("the window rolls: turns older than windowMs no longer count", () => {
    for (let i = 0; i < 3; i++) charge("a", T0);
    expect(charge("a", T0 + 59_999).allowed).toBe(false);
    expect(charge("a", T0 + 60_000).allowed).toBe(true);
  });

  it("accounts are independent", () => {
    for (let i = 0; i < 3; i++) charge("a", T0, budget, "one");
    expect(charge("a", T0, budget, "one").allowed).toBe(false);
    expect(charge("a", T0, budget, "two").allowed).toBe(true);
  });

  it("disabled allows everything", () => {
    const off = { ...budget, enabled: false };
    for (let i = 0; i < 50; i++) {
      expect(charge("a", T0, off).allowed).toBe(true);
    }
  });

  it("keeps the sender table bounded under a spray of distinct senders", () => {
    const wide = { enabled: true, perSender: 1, perAccount: 1_000_000, windowMs: 60_000 };
    for (let i = 0; i < 5_000; i++) {
      expect(charge(`s${i}`, T0 + i, wide).allowed).toBe(true);
    }
    expect(trackedSenderCountForTests("default")).toBeLessThanOrEqual(1_000);
  });
});
