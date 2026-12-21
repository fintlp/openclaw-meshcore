/**
 * Link watchdog: notices a connection that stays open but carries no data.
 *
 * The plugin polls the node for waiting messages every 5 s, and the node
 * answers each poll over the same connection (nothing goes on air). When no
 * frame of any kind arrives for `timeoutMs`, the link is treated as dead and
 * `onSilent` runs once, so the account can reconnect. Without it, a socket
 * that stays open while the node sends nothing is only noticed by the host's
 * 30 min stale-socket check. Same logic as openclaw-meshtastic.
 *
 * Kept small on purpose: one timestamp per frame and one unref'd timer.
 * Never throws out of a timer (an uncaught exception exits the gateway).
 */

/** Default silence before a reconnect, in seconds. */
export const DEFAULT_LINK_WATCHDOG_SECONDS = 300;
/** Smallest accepted non-zero value, in seconds. */
export const MIN_LINK_WATCHDOG_SECONDS = 60;
/** How often the silence is checked. */
export const LINK_WATCHDOG_CHECK_MS = 30_000;
/** Transport activity is forwarded to the host at most this often. */
export const LINK_ACTIVITY_REPORT_MS = 30_000;

/**
 * Silence limit in ms from the account setting. Unset means the default,
 * 0 turns the watchdog off. Values below the minimum are raised to it.
 */
export function resolveLinkWatchdogMs(seconds: number | undefined): number {
  if (seconds === undefined || seconds === null || !Number.isFinite(seconds)) {
    return DEFAULT_LINK_WATCHDOG_SECONDS * 1_000;
  }
  if (seconds <= 0) {
    return 0;
  }
  return Math.max(MIN_LINK_WATCHDOG_SECONDS, Math.floor(seconds)) * 1_000;
}

export type LinkWatchdog = {
  /** Record that a frame arrived from the radio. */
  touch: () => void;
  /** Stop checking. Safe to call more than once. */
  stop: () => void;
};

export function startLinkWatchdog(params: {
  timeoutMs: number;
  onSilent: (silentMs: number) => void;
  /** Called with the frame time, at most every activityReportMs. */
  onActivity?: (at: number) => void;
  checkEveryMs?: number;
  activityReportMs?: number;
  now?: () => number;
}): LinkWatchdog {
  const now = params.now ?? Date.now;
  const reportEvery = params.activityReportMs ?? LINK_ACTIVITY_REPORT_MS;
  let lastFrameAt = now();
  let lastReportedAt = Number.NEGATIVE_INFINITY;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const stop = () => {
    stopped = true;
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const touch = () => {
    if (stopped) {
      return;
    }
    const at = now();
    lastFrameAt = at;
    if (params.onActivity && at - lastReportedAt >= reportEvery) {
      lastReportedAt = at;
      try {
        params.onActivity(at);
      } catch {
        // Status reporting must never break the frame path.
      }
    }
  };

  if (params.timeoutMs > 0) {
    // Wall clock on purpose: after a laptop sleep the gap counts as silence,
    // so the link is rebuilt right after wake instead of waiting.
    timer = setInterval(() => {
      if (stopped) {
        return;
      }
      const silentMs = now() - lastFrameAt;
      if (silentMs < params.timeoutMs) {
        return;
      }
      stop();
      try {
        params.onSilent(silentMs);
      } catch {
        // Never throw out of a timer.
      }
    }, params.checkEveryMs ?? LINK_WATCHDOG_CHECK_MS);
    timer.unref?.();
  }

  return { touch, stop };
}
