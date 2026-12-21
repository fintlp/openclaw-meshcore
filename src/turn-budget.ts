/**
 * Inbound turn budget: a rolling-window cap on admitted agent turns, per
 * sender and per account (review backlog row 9).
 *
 * The default comes from the airtime budget. Every answered turn costs at
 * least one radio packet, so the plugin's send limits already bound how many
 * turns the bot can answer: the per-session send limit (sessionSendRateLimit)
 * caps turns per sender, the account send limit (sendRateLimit) caps turns
 * per account, each over its own window. inboundTurnBudget can only make
 * these tighter: an explicit perSender/perAccount above the airtime value is
 * clamped to it, and an explicit windowMs shorter than the airtime window is
 * ignored. With a send limit switched off, only explicit values apply.
 *
 * Every admitted mesh message that would start an agent turn is charged here,
 * after admission and before routing and durability intake. Over budget, the
 * message is dropped: no agent turn, no reply, no airtime, and one log line
 * per sender and window (sender cap) or per account and window (account
 * cap). Only senders that were admitted are tracked, at most
 * MAX_TRACKED_SENDERS per account, so a spray of made-up sender ids cannot
 * grow the state. Replays of stored events are not charged; they were
 * charged live. State is in memory and resets on restart.
 */

export type TurnBudgetConfig = {
  enabled?: boolean;
  /** Tighter cap on admitted turns per sender. Default: the per-session send limit. */
  perSender?: number;
  /** Tighter cap on admitted turns per account. Default: the account send limit. */
  perAccount?: number;
  /** Longer window for both caps. Default: each send limit's own window. */
  windowMs?: number;
};

export type TurnLimit = { max: number; windowMs: number };

/** The airtime budget the turn budget derives from (undefined = that send limit is off). */
export type AirtimeTurnLimits = { sender?: TurnLimit; account?: TurnLimit };

export type ResolvedTurnBudget = {
  enabled: boolean;
  sender?: TurnLimit;
  account?: TurnLimit;
};

/** Window used for an explicit cap when the matching send limit is off. */
export const DEFAULT_TURN_WINDOW_MS = 600_000;

/** Upper bound on tracked senders per account; the stalest sender is evicted first. */
const MAX_TRACKED_SENDERS = 1_000;

function tighten(
  base: TurnLimit | undefined,
  max: number | undefined,
  windowMs: number | undefined,
): TurnLimit | undefined {
  if (!base) {
    return max === undefined ? undefined : { max, windowMs: windowMs ?? DEFAULT_TURN_WINDOW_MS };
  }
  return {
    max: Math.min(base.max, max ?? base.max),
    windowMs: Math.max(base.windowMs, windowMs ?? base.windowMs),
  };
}

export function resolveTurnBudget(
  config: TurnBudgetConfig | undefined,
  airtime: AirtimeTurnLimits,
): ResolvedTurnBudget {
  return {
    enabled: config?.enabled ?? true,
    sender: tighten(airtime.sender, config?.perSender, config?.windowMs),
    account: tighten(airtime.account, config?.perAccount, config?.windowMs),
  };
}

type AccountState = {
  turns: number[];
  senders: Map<string, number[]>;
  /** Last time a sender-cap drop was logged, per tracked sender (log throttle). */
  loggedAt: Map<string, number>;
  /** Last time an account-cap drop was logged (log throttle, one per account). */
  accountLoggedAt?: number;
};

const accounts = new Map<string, AccountState>();

function stateFor(accountId: string): AccountState {
  let state = accounts.get(accountId);
  if (!state) {
    state = { turns: [], senders: new Map(), loggedAt: new Map() };
    accounts.set(accountId, state);
  }
  return state;
}

function trim(times: number[], cutoff: number): void {
  let drop = 0;
  while (drop < times.length && times[drop]! <= cutoff) {
    drop += 1;
  }
  if (drop > 0) {
    times.splice(0, drop);
  }
}

/** Longest window in use; history older than this is never needed. */
function keepWindow(budget: ResolvedTurnBudget): number {
  return Math.max(budget.sender?.windowMs ?? 0, budget.account?.windowMs ?? 0);
}

function countSince(times: number[], cutoff: number): { count: number; oldest?: number } {
  let i = 0;
  while (i < times.length && times[i]! <= cutoff) {
    i += 1;
  }
  return { count: times.length - i, oldest: times[i] };
}

export type TurnBudgetDecision =
  | { allowed: true }
  | {
      allowed: false;
      scope: "sender" | "account";
      retryAfterMs: number;
      /** True for the first drop of this sender in the current window: log it. */
      log: boolean;
    };

/**
 * Charge one admitted turn. Returns allowed:false (and charges nothing) when
 * the sender or the account budget for its window is used up.
 */
export function chargeInboundTurn(params: {
  accountId: string;
  senderKey: string;
  budget: ResolvedTurnBudget;
  now?: number;
}): TurnBudgetDecision {
  const { budget } = params;
  if (!budget.enabled || (!budget.sender && !budget.account)) {
    return { allowed: true };
  }
  const now = params.now ?? Date.now();
  const keepCutoff = now - keepWindow(budget);
  const state = stateFor(params.accountId);
  trim(state.turns, keepCutoff);
  let senderTurns = state.senders.get(params.senderKey);
  if (senderTurns) {
    trim(senderTurns, keepCutoff);
  }

  let scope: "sender" | "account" | undefined;
  let retryAt = now;
  if (budget.sender && senderTurns) {
    const used = countSince(senderTurns, now - budget.sender.windowMs);
    if (used.count >= budget.sender.max) {
      scope = "sender";
      retryAt = (used.oldest ?? now) + budget.sender.windowMs;
    }
  }
  if (scope === undefined && budget.account) {
    const used = countSince(state.turns, now - budget.account.windowMs);
    if (used.count >= budget.account.max) {
      scope = "account";
      retryAt = (used.oldest ?? now) + budget.account.windowMs;
    }
  }
  if (scope !== undefined) {
    // The sender cap only applies to a sender already in state.senders, which
    // is bounded, so its throttle entry is bounded too. An account-cap drop
    // can come from any sender id, so it is throttled per account and never
    // adds an entry for the sender.
    let log: boolean;
    if (scope === "sender") {
      const last = state.loggedAt.get(params.senderKey);
      log = last === undefined || now - last >= budget.sender!.windowMs;
      if (log) {
        state.loggedAt.set(params.senderKey, now);
      }
    } else {
      const last = state.accountLoggedAt;
      log = last === undefined || now - last >= budget.account!.windowMs;
      if (log) {
        state.accountLoggedAt = now;
      }
    }
    return { allowed: false, scope, retryAfterMs: Math.max(1, retryAt - now), log };
  }

  if (!senderTurns) {
    senderTurns = [];
    if (state.senders.size >= MAX_TRACKED_SENDERS) {
      evictStalest(state, keepCutoff);
    }
    state.senders.set(params.senderKey, senderTurns);
  }
  senderTurns.push(now);
  state.turns.push(now);
  return { allowed: true };
}

function evictStalest(state: AccountState, cutoff: number): void {
  let stalestKey: string | undefined;
  let stalestAt = Number.POSITIVE_INFINITY;
  for (const [key, times] of state.senders) {
    trim(times, cutoff);
    if (times.length === 0) {
      state.senders.delete(key);
      state.loggedAt.delete(key);
      return;
    }
    const last = times[times.length - 1]!;
    if (last < stalestAt) {
      stalestAt = last;
      stalestKey = key;
    }
  }
  if (stalestKey !== undefined) {
    state.senders.delete(stalestKey);
    state.loggedAt.delete(stalestKey);
  }
}

/** @internal Test-only: number of senders tracked for an account. */
export function trackedSenderCountForTests(accountId: string): number {
  return accounts.get(accountId)?.senders.size ?? 0;
}

/** @internal Test-only: number of log-throttle entries kept for an account. */
export function loggedSenderCountForTests(accountId: string): number {
  return accounts.get(accountId)?.loggedAt.size ?? 0;
}

/** @internal Test-only reset. */
export function clearTurnBudgetState(): void {
  accounts.clear();
}
