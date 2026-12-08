/**
 * Airtime guard for the test peer. Every frame the harness asks the peer to
 * transmit is charged here first, with its LoRa time on air. A send that
 * would pass the per-run or the rolling one-hour cap is refused before it
 * reaches the radio, and the run stops. The hour ledger is persisted so that
 * back-to-back runs share one budget.
 *
 * Defaults keep the peer far below the EU868 10 % duty cycle of the
 * 869.4-869.65 MHz sub-band: 60 s per run, 120 s per hour (3.3 %).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { SafetyStop, formatMs } from "./util.js";

const HOUR_MS = 60 * 60 * 1000;

export type AirtimeGuardOptions = {
  perRunMs: number;
  perHourMs: number;
  /** JSON file for the rolling hour. Omit to keep it in memory (tests). */
  ledgerPath?: string;
  now?: () => number;
};

export class PeerAirtimeGuard {
  private runMs = 0;
  private charges: Array<[at: number, ms: number]> = [];
  private readonly now: () => number;

  constructor(private readonly opts: AirtimeGuardOptions) {
    this.now = opts.now ?? Date.now;
    this.charges = this.load();
  }

  get usedThisRunMs(): number {
    return this.runMs;
  }

  usedThisHourMs(): number {
    this.prune();
    return this.charges.reduce((sum, [, ms]) => sum + ms, 0);
  }

  /** Throws SafetyStop when the frame would pass a cap. Records it otherwise. */
  charge(ms: number, what: string): void {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new SafetyStop(`airtime guard: bad airtime estimate for ${what}`);
    }
    const hour = this.usedThisHourMs();
    if (this.runMs + ms > this.opts.perRunMs) {
      throw new SafetyStop(
        `airtime guard: ${what} (${formatMs(ms)}) would pass the per-run cap of ${formatMs(this.opts.perRunMs)} (used ${formatMs(this.runMs)})`,
      );
    }
    if (hour + ms > this.opts.perHourMs) {
      throw new SafetyStop(
        `airtime guard: ${what} (${formatMs(ms)}) would pass the one-hour cap of ${formatMs(this.opts.perHourMs)} (used ${formatMs(hour)} in the last hour)`,
      );
    }
    this.runMs += ms;
    this.charges.push([this.now(), ms]);
    this.save();
  }

  private prune(): void {
    const cutoff = this.now() - HOUR_MS;
    this.charges = this.charges.filter(([at]) => at > cutoff && at <= this.now() + HOUR_MS);
  }

  private load(): Array<[number, number]> {
    if (!this.opts.ledgerPath) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.opts.ledgerPath, "utf8")) as { charges?: unknown };
      if (!Array.isArray(parsed.charges)) return [];
      return parsed.charges.filter(
        (c): c is [number, number] =>
          Array.isArray(c) && typeof c[0] === "number" && typeof c[1] === "number" && c[1] >= 0,
      );
    } catch {
      return [];
    }
  }

  private save(): void {
    if (!this.opts.ledgerPath) return;
    this.prune();
    mkdirSync(dirname(this.opts.ledgerPath), { recursive: true, mode: 0o700 });
    const tmp = `${this.opts.ledgerPath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, charges: this.charges })}\n`, { mode: 0o600 });
    renameSync(tmp, this.opts.ledgerPath);
  }
}
