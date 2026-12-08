import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { calculateLoraAirtimeMs } from "./airtime.js";
import { SendRateLimitExceededError } from "./rate-limit.js";
import { pluginStateDir } from "./state-dir.js";

/**
 * Airtime budget: charges every transmitted packet its real LoRa time on air
 * and keeps the bot's share of the channel under a duty-cycle target.
 *
 * EU868 (869.4 to 869.65 MHz, the sub-band both Meshtastic EU_868 and the
 * MeshCore EU narrow preset use) allows a 10% duty cycle, 360 s per rolling
 * hour, for everything the node transmits. The bot gets dutyCyclePercent
 * (default 9) of that hour; the rest stays free for the node's own traffic
 * (relays, telemetry, adverts, ACKs).
 *
 * Time on air follows the Semtech LoRa formula (airtime.ts, the same estimator
 * send pacing uses) from the node's own radio settings in SelfInfo, with
 * explicit header and CRC on, and low data rate optimisation when a symbol
 * exceeds 16 ms.
 * The packet size is the text plus a conservative protocol overhead.
 *
 * Charges survive a restart: they are kept in a small JSON file in the plugin
 * state directory, so a boot loop cannot reset the budget. A message is
 * charged whole before its first frame, so it is either sent whole or refused
 * whole.
 */

export type LoraRadio = {
  /** Bandwidth in Hz, e.g. 250000. */
  bandwidthHz: number;
  /** Spreading factor 5..12. */
  spreadingFactor: number;
  /** Coding rate denominator 5..8 (4/5..4/8). */
  codingRate: number;
  /** Preamble length in symbols. */
  preambleSymbols: number;
};

export type AirtimeBudgetConfig = {
  enabled?: boolean;
  dutyCyclePercent?: number;
  windowMs?: number;
};

export type ResolvedAirtimeBudget = {
  enabled: boolean;
  dutyCyclePercent: number;
  windowMs: number;
};

/** Defaults. Change them here; the config schema and docs follow these values. */
export const AIRTIME_BUDGET_DEFAULTS: ResolvedAirtimeBudget = {
  enabled: true,
  dutyCyclePercent: 9,
  windowMs: 3_600_000,
};

export function resolveAirtimeBudget(raw: AirtimeBudgetConfig | undefined): ResolvedAirtimeBudget {
  const value = raw ?? {};
  return {
    enabled: typeof value.enabled === "boolean" ? value.enabled : AIRTIME_BUDGET_DEFAULTS.enabled,
    dutyCyclePercent:
      typeof value.dutyCyclePercent === "number" && value.dutyCyclePercent > 0 && value.dutyCyclePercent <= 100
        ? value.dutyCyclePercent
        : AIRTIME_BUDGET_DEFAULTS.dutyCyclePercent,
    windowMs:
      typeof value.windowMs === "number" && value.windowMs >= 60_000
        ? value.windowMs
        : AIRTIME_BUDGET_DEFAULTS.windowMs,
  };
}

export function airtimeBudgetMs(budget: ResolvedAirtimeBudget): number {
  return (budget.windowMs * budget.dutyCyclePercent) / 100;
}

/** LoRa time on air in milliseconds for one packet of payloadBytes (Semtech formula, see airtime.ts). */
export function loraTimeOnAirMs(payloadBytes: number, radio: LoraRadio): number {
  return calculateLoraAirtimeMs({
    payloadBytes,
    spreadingFactor: radio.spreadingFactor,
    bandwidthHz: radio.bandwidthHz,
    codingRate: radio.codingRate,
    preambleSymbols: radio.preambleSymbols,
  });
}

// ---------------------------------------------------------------------------
// Per-account radio settings, reported by the node after connect.
// ---------------------------------------------------------------------------

const radios = new Map<string, LoraRadio>();

export function setAccountRadio(accountId: string, radio: LoraRadio | undefined): void {
  if (radio && isPlausibleRadio(radio)) {
    radios.set(accountId, radio);
  } else {
    radios.delete(accountId);
  }
}

/** The node's radio settings, or the fallback when the node has not reported them. */
export function getAccountRadio(accountId: string, fallback: LoraRadio): { radio: LoraRadio; reported: boolean } {
  const radio = radios.get(accountId);
  return radio ? { radio, reported: true } : { radio: fallback, reported: false };
}

function isPlausibleRadio(radio: LoraRadio): boolean {
  return (
    Number.isFinite(radio.bandwidthHz) &&
    radio.bandwidthHz >= 7_800 &&
    radio.bandwidthHz <= 1_625_000 &&
    Number.isInteger(radio.spreadingFactor) &&
    radio.spreadingFactor >= 5 &&
    radio.spreadingFactor <= 12 &&
    Number.isInteger(radio.codingRate) &&
    radio.codingRate >= 5 &&
    radio.codingRate <= 8 &&
    radio.preambleSymbols > 0
  );
}

// ---------------------------------------------------------------------------
// Charges, persisted per account.
// ---------------------------------------------------------------------------

type Charge = [at: number, ms: number];

const charges = new Map<string, Charge[]>();
let persistDirOverride: string | undefined;
let persistDisabled = Boolean(process.env.VITEST);

/** @internal Tests: persist into this directory (enables persistence under vitest). */
export function setAirtimePersistDirForTests(dir: string | undefined): void {
  persistDirOverride = dir;
  persistDisabled = dir === undefined ? Boolean(process.env.VITEST) : false;
}

/** @internal Tests: drop in-memory charges and radio settings. */
export function clearAirtimeState(): void {
  charges.clear();
  radios.clear();
}

const fileBaseName = "meshcore-airtime";

function statePath(accountId: string): string {
  const dir = persistDirOverride ?? pluginStateDir();
  const safe = accountId.replace(/[^A-Za-z0-9_-]/g, "_");
  return join(dir, `${fileBaseName}-${safe}.json`);
}

function load(accountId: string): Charge[] {
  let list = charges.get(accountId);
  if (list) {
    return list;
  }
  list = [];
  if (!persistDisabled) {
    try {
      const parsed = JSON.parse(readFileSync(statePath(accountId), "utf8")) as { charges?: unknown };
      if (Array.isArray(parsed.charges)) {
        for (const item of parsed.charges) {
          if (
            Array.isArray(item) &&
            typeof item[0] === "number" &&
            typeof item[1] === "number" &&
            Number.isFinite(item[0]) &&
            Number.isFinite(item[1]) &&
            item[1] >= 0
          ) {
            list.push([item[0], item[1]]);
          }
        }
        list.sort((a, b) => a[0] - b[0]);
      }
    } catch {
      // Missing or unreadable file: start empty.
    }
  }
  charges.set(accountId, list);
  return list;
}

function save(accountId: string, list: Charge[], log?: (line: string) => void): void {
  if (persistDisabled) {
    return;
  }
  try {
    const path = statePath(accountId);
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, charges: list })}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    // Best effort: the in-memory budget still applies until the next restart.
    log?.(`airtime budget: state write failed (${err instanceof Error ? err.message : String(err)})`);
  }
}

function prune(list: Charge[], now: number, windowMs: number): void {
  const cutoff = now - windowMs;
  let drop = 0;
  // A clock step backwards must not make old charges count forever: anything
  // stamped in the future by more than a window is dropped too.
  while (drop < list.length && list[drop]![0] <= cutoff) {
    drop += 1;
  }
  if (drop > 0) {
    list.splice(0, drop);
  }
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]![0] > now + windowMs) {
      list.splice(i, 1);
    }
  }
}

export function airtimeUsedMs(accountId: string, budget: ResolvedAirtimeBudget, now = Date.now()): number {
  const list = load(accountId);
  prune(list, now, budget.windowMs);
  return list.reduce((sum, [, ms]) => sum + ms, 0);
}

/**
 * Charge a message's packets against the airtime budget, or refuse it whole
 * with a typed error that carries retryAfterMs. Nothing is charged on refusal.
 */
export function assertAirtimeBudget(params: {
  accountId: string;
  /** Time on air of each packet this message will transmit. */
  packetMs: number[];
  budget: ResolvedAirtimeBudget;
  channelLabel: string;
  configPath: string;
  now?: number;
  log?: (line: string) => void;
}): void {
  const { budget } = params;
  if (!budget.enabled || params.packetMs.length === 0) {
    return;
  }
  const now = params.now ?? Date.now();
  const list = load(params.accountId);
  prune(list, now, budget.windowMs);
  const used = list.reduce((sum, [, ms]) => sum + ms, 0);
  const need = params.packetMs.reduce((sum, ms) => sum + ms, 0);
  const limit = airtimeBudgetMs(budget);
  if (used + need > limit) {
    // Earliest moment enough old charges have aged out for this message to fit.
    let freed = 0;
    let retryAt = now + budget.windowMs;
    for (const [at, ms] of list) {
      freed += ms;
      if (used - freed + need <= limit) {
        retryAt = at + budget.windowMs;
        break;
      }
    }
    const retryAfterMs = Math.max(1_000, retryAt - now);
    const windowMinutes = Math.round(budget.windowMs / 60_000);
    throw new SendRateLimitExceededError(
      `${params.channelLabel} airtime budget reached: ${(used / 1000).toFixed(1)} s on air in the last ` +
        `${windowMinutes}m (limit ${(limit / 1000).toFixed(1)} s, ${budget.dutyCyclePercent}% duty cycle); ` +
        `this message needs ${(need / 1000).toFixed(1)} s more. Retry in ~${Math.ceil(retryAfterMs / 1_000)}s, ` +
        `or tune ${params.configPath} (LoRa airtime rule).`,
      retryAfterMs,
    );
  }
  for (const ms of params.packetMs) {
    list.push([now, Math.round(ms * 10) / 10]);
  }
  save(params.accountId, list, params.log);
}

/** How many packets of this size fit in a window share of the budget. */
export function packetsThatFit(budget: ResolvedAirtimeBudget, windowMs: number, packetMs: number): number {
  if (packetMs <= 0) {
    return Number.MAX_SAFE_INTEGER;
  }
  return Math.max(1, Math.floor((windowMs * budget.dutyCyclePercent) / 100 / packetMs));
}
