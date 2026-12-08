/**
 * DMs the peer sent in earlier runs, kept so a later run can replay them
 * after the plugin's 24 h dedupe window. Only test text the harness wrote is
 * stored (nonce strings), never anything received from the mesh.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type ReplayEntry = {
  /** Peer identity the DM went out under (node id or public key hex). */
  peer: string;
  /** Gateway identity it went to. */
  gateway: string;
  sentAt: number;
  text: string;
  /** Plugin-specific identity of the frame: packet id or sender timestamp. */
  frameId: number;
  /** Set once a later run replayed it. */
  replayedAt?: number;
};

const MAX_ENTRIES = 200;
const MAX_AGE_MS = 40 * 24 * 60 * 60 * 1000;

export class ReplayLedger {
  private entries: ReplayEntry[];

  constructor(private readonly path?: string) {
    this.entries = this.load();
  }

  all(): readonly ReplayEntry[] {
    return this.entries;
  }

  add(entry: ReplayEntry): void {
    this.entries.push(entry);
    this.save();
  }

  /** Oldest unreplayed entry for this pair whose age is within [minAgeMs, maxAgeMs]. */
  pick(peer: string, gateway: string, minAgeMs: number, maxAgeMs: number, now = Date.now()): ReplayEntry | undefined {
    return this.entries
      .filter(
        (e) =>
          e.peer === peer &&
          e.gateway === gateway &&
          e.replayedAt === undefined &&
          now - e.sentAt >= minAgeMs &&
          now - e.sentAt <= maxAgeMs,
      )
      .sort((a, b) => a.sentAt - b.sentAt)[0];
  }

  markReplayed(entry: ReplayEntry, at = Date.now()): void {
    entry.replayedAt = at;
    this.save();
  }

  private load(): ReplayEntry[] {
    if (!this.path) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as { entries?: unknown };
      if (!Array.isArray(parsed.entries)) return [];
      return parsed.entries.filter(
        (e): e is ReplayEntry =>
          !!e &&
          typeof e === "object" &&
          typeof (e as ReplayEntry).peer === "string" &&
          typeof (e as ReplayEntry).gateway === "string" &&
          typeof (e as ReplayEntry).sentAt === "number" &&
          typeof (e as ReplayEntry).text === "string" &&
          typeof (e as ReplayEntry).frameId === "number",
      );
    } catch {
      return [];
    }
  }

  private save(): void {
    if (!this.path) return;
    const now = Date.now();
    this.entries = this.entries.filter((e) => now - e.sentAt <= MAX_AGE_MS).slice(-MAX_ENTRIES);
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, entries: this.entries }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}
