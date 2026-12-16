import { describe, expect, it } from "vitest";
import {
  chargeInboundTurn,
  loggedSenderCountForTests,
  resolveTurnBudget,
  trackedSenderCountForTests,
  type ResolvedTurnBudget,
} from "./turn-budget.js";

const T0 = 1_000_000;
const airtime = { sender: { max: 10, windowMs: 600_000 }, account: { max: 20, windowMs: 600_000 } };
const budget: ResolvedTurnBudget = {
  enabled: true,
  sender: { max: 3, windowMs: 60_000 },
  account: { max: 5, windowMs: 60_000 },
};

function charge(sender: string, now: number, b: ResolvedTurnBudget = budget, accountId = "default") {
  return chargeInboundTurn({ accountId, senderKey: sender, budget: b, now });
}

describe("inbound turn budget: derivation from the airtime budget", () => {
  it("defaults to the send limits", () => {
    expect(resolveTurnBudget(undefined, airtime)).toEqual({ enabled: true, ...airtime });
  });

  it("explicit values can only tighten", () => {
    expect(resolveTurnBudget({ perSender: 4, perAccount: 50 }, airtime)).toEqual({
      enabled: true,
      sender: { max: 4, windowMs: 600_000 },
      account: { max: 20, windowMs: 600_000 },
    });
    // A longer window is tighter and applies; a shorter one is ignored.
    expect(resolveTurnBudget({ windowMs: 3_600_000 }, airtime).sender).toEqual({ max: 10, windowMs: 3_600_000 });
    expect(resolveTurnBudget({ windowMs: 60_000 }, airtime).sender).toEqual({ max: 10, windowMs: 600_000 });
  });

  it("follows a changed send limit", () => {
    const tighterAir = { sender: { max: 5, windowMs: 600_000 }, account: { max: 8, windowMs: 1_200_000 } };
    expect(resolveTurnBudget(undefined, tighterAir)).toEqual({ enabled: true, ...tighterAir });
  });

  it("with a send limit off, only explicit values apply", () => {
    expect(resolveTurnBudget(undefined, {})).toEqual({ enabled: true, sender: undefined, account: undefined });
    expect(resolveTurnBudget({ perAccount: 40 }, {}).account).toEqual({ max: 40, windowMs: 600_000 });
  });

  it("enabled false is kept", () => {
    expect(resolveTurnBudget({ enabled: false }, airtime).enabled).toBe(false);
  });
});

describe("inbound turn budget: charging", () => {
  it("allows up to the sender cap, then drops that sender with a retry hint", () => {
    for (let i = 0; i < 3; i++) {
      expect(charge("a", T0 + i).allowed).toBe(true);
    }
    expect(charge("a", T0 + 10)).toEqual({ allowed: false, scope: "sender", retryAfterMs: 60_000 - 10, log: true });
    expect(charge("b", T0 + 11).allowed).toBe(true);
  });

  it("logs only the first drop per sender and window", () => {
    for (let i = 0; i < 3; i++) charge("a", T0);
    expect(charge("a", T0 + 1)).toMatchObject({ allowed: false, log: true });
    expect(charge("a", T0 + 2)).toMatchObject({ allowed: false, log: false });
  });

  it("a dropped turn is not charged", () => {
    for (let i = 0; i < 3; i++) charge("a", T0);
    for (let i = 0; i < 20; i++) charge("a", T0 + 1 + i);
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

  it("each cap rolls over its own window", () => {
    const mixed: ResolvedTurnBudget = {
      enabled: true,
      sender: { max: 1, windowMs: 10_000 },
      account: { max: 2, windowMs: 100_000 },
    };
    expect(charge("a", T0, mixed).allowed).toBe(true);
    expect(charge("a", T0 + 9_999, mixed)).toMatchObject({ allowed: false, scope: "sender" });
    expect(charge("a", T0 + 10_000, mixed).allowed).toBe(true);
    expect(charge("a", T0 + 20_000, mixed)).toMatchObject({ allowed: false, scope: "account", retryAfterMs: 80_000 });
    expect(charge("a", T0 + 100_000, mixed).allowed).toBe(true);
  });

  it("accounts are independent", () => {
    for (let i = 0; i < 3; i++) charge("a", T0, budget, "one");
    expect(charge("a", T0, budget, "one").allowed).toBe(false);
    expect(charge("a", T0, budget, "two").allowed).toBe(true);
  });

  it("disabled, or no cap at all, allows everything", () => {
    for (let i = 0; i < 50; i++) {
      expect(charge("a", T0, { ...budget, enabled: false }).allowed).toBe(true);
      expect(charge("b", T0, { enabled: true }).allowed).toBe(true);
    }
  });

  it("keeps the sender table bounded under a spray of distinct senders", () => {
    const wide: ResolvedTurnBudget = { enabled: true, sender: { max: 1, windowMs: 60_000 } };
    for (let i = 0; i < 5_000; i++) {
      expect(charge(`s${i}`, T0 + i, wide).allowed).toBe(true);
    }
    expect(trackedSenderCountForTests("default")).toBeLessThanOrEqual(1_000);
  });

  it("account-cap drops from many made-up senders keep no per-sender state and log once per window", () => {
    for (const s of ["a", "b", "c", "d", "e"]) {
      expect(charge(s, T0).allowed).toBe(true);
    }
    let logged = 0;
    for (let i = 0; i < 20_000; i++) {
      const d = charge(`spoof${i}`, T0 + 1 + (i % 1_000));
      expect(d).toMatchObject({ allowed: false, scope: "account" });
      if (d.log) logged += 1;
    }
    expect(logged).toBe(1);
    expect(trackedSenderCountForTests("default")).toBe(5);
    expect(loggedSenderCountForTests("default")).toBe(0);
    // The next window logs again, once.
    for (let i = 0; i < 5; i++) {
      expect(charge(`w${i}`, T0 + 60_001).allowed).toBe(true);
    }
    const again = [0, 1, 2].map((i) => charge(`y${i}`, T0 + 60_002).log);
    expect(again).toEqual([true, false, false]);
  });

  it("sender-cap log entries stay within the tracked-sender bound", () => {
    const tight: ResolvedTurnBudget = { enabled: true, sender: { max: 1, windowMs: 600_000 } };
    for (let i = 0; i < 3_000; i++) {
      charge(`s${i}`, T0 + i, tight);
      charge(`s${i}`, T0 + i, tight);
    }
    expect(trackedSenderCountForTests("default")).toBeLessThanOrEqual(1_000);
    expect(loggedSenderCountForTests("default")).toBeLessThanOrEqual(1_000);
  });
});
