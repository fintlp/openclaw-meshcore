/**
 * Inbound turn budget: a rolling-window cap on admitted agent turns, per
 * sender and per account (review backlog row 9).
 *
 * Every admitted mesh message that would start an agent turn is charged here,
 * after admission and before routing and durability intake. Over budget, the
 * message is dropped: no agent turn, no reply, no airtime, and one log line
 * per sender and window. This bounds model cost and session churn when a
 * paired or allowlisted node (or a spoofer using its number) floods the
 * gateway. Replays of stored events are not charged; they were charged live.
 *
 * State is in memory and resets on restart.
 */

export type TurnBudgetConfig = {
  enabled?: boolean;
  /** Admitted turns per sender per window (default 10). */
  perSender?: number;
  /** Admitted turns per account per window, all senders together (default 30). */
  perAccount?: number;
  /** Window length in ms (default 600000, 10 minutes). */
  windowMs?: number;
};

export type ResolvedTurnBudget = {
  enabled: boolean;
  perSender: number;
  perAccount: number;
  windowMs: number;
};

/** Defaults. Change them here; the config schema and docs follow these values. */
export const DEFAULT_TURN_BUDGET: ResolvedTurnBudget = {
  enabled: true,
  perSender: 10,
  perAccount: 30,
  windowMs: 600_000,
};

/** Upper bound on tracked senders per account; the stalest sender is evicted first. */
const MAX_TRACKED_SENDERS = 1_000;

export function resolveTurnBudget(config?: TurnBudgetConfig): ResolvedTurnBudget {
  return {
    enabled: config?.enabled ?? DEFAULT_TURN_BUDGET.enabled,
    perSender: config?.perSender ?? DEFAULT_TURN_BUDGET.perSender,
    perAccount: config?.perAccount ?? DEFAULT_TURN_BUDGET.perAccount,
    windowMs: config?.windowMs ?? DEFAULT_TURN_BUDGET.windowMs,
  };
}

type AccountState = {
  turns: number[];
  senders: Map<string, number[]>;
  /** Last time a drop was logged, per sender (log throttle). */
  loggedAt: Map<string, number>;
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
 * the sender or the account budget for the window is used up.
 */
export function chargeInboundTurn(params: {
  accountId: string;
  senderKey: string;
  budget: ResolvedTurnBudget;
  now?: number;
}): TurnBudgetDecision {
  const { budget } = params;
  if (!budget.enabled) {
    return { allowed: true };
  }
  const now = params.now ?? Date.now();
  const cutoff = now - budget.windowMs;
  const state = stateFor(params.accountId);
  trim(state.turns, cutoff);
  let senderTurns = state.senders.get(params.senderKey);
  if (senderTurns) {
    trim(senderTurns, cutoff);
  }

  let scope: "sender" | "account" | undefined;
  let oldest: number | undefined;
  if (senderTurns && senderTurns.length >= budget.perSender) {
    scope = "sender";
    oldest = senderTurns[0];
  } else if (state.turns.length >= budget.perAccount) {
    scope = "account";
    oldest = state.turns[0];
  }
  if (scope !== undefined) {
    const retryAfterMs = Math.max(1, (oldest ?? now) + budget.windowMs - now);
    const last = state.loggedAt.get(params.senderKey);
    const log = last === undefined || now - last >= budget.windowMs;
    if (log) {
      state.loggedAt.set(params.senderKey, now);
    }
    return { allowed: false, scope, retryAfterMs, log };
  }

  if (!senderTurns) {
    senderTurns = [];
    if (state.senders.size >= MAX_TRACKED_SENDERS) {
      evictStalest(state, cutoff);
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

/** @internal Test-only reset. */
export function clearTurnBudgetState(): void {
  accounts.clear();
}
