/**
 * Read-only tail of the gateway log. The harness never writes to the log and
 * never talks to the gateway process; it only reads lines appended after a
 * mark. Plugin lines reach gateway.log raw (console.* and ctx.log), without a
 * reliable timestamp, so matching is by content after a byte offset.
 */
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { sleep } from "./util.js";

export type LogMark = { offset: number; at: number };

export class GatewayLogTail {
  private offset = 0;
  private carry = "";
  private readonly lines: Array<{ offset: number; text: string }> = [];
  private rotated = 0;

  constructor(readonly path: string) {}

  /** Throws when the log cannot be read. Starts at the current end of file. */
  open(): void {
    const size = statSync(this.path).size;
    this.offset = size;
  }

  get rotations(): number {
    return this.rotated;
  }

  /** Pull new bytes into the line buffer. Never throws for a missing file mid-run. */
  poll(): void {
    let size: number;
    try {
      size = statSync(this.path).size;
    } catch {
      return;
    }
    if (size < this.offset) {
      // Rotated or truncated: start again from the top of the new file.
      this.rotated += 1;
      this.offset = 0;
      this.carry = "";
    }
    if (size === this.offset) return;
    const fd = openSync(this.path, "r");
    try {
      const max = Math.min(size - this.offset, 8 * 1024 * 1024);
      const buf = Buffer.alloc(max);
      const read = readSync(fd, buf, 0, max, this.offset);
      const startOffset = this.offset;
      this.offset += read;
      const text = this.carry + buf.subarray(0, read).toString("utf8");
      const parts = text.split("\n");
      this.carry = parts.pop() ?? "";
      let pos = startOffset;
      for (const line of parts) {
        this.lines.push({ offset: pos, text: line });
        pos += Buffer.byteLength(line, "utf8") + 1;
      }
      // Keep memory bounded on a busy gateway.
      if (this.lines.length > 50_000) this.lines.splice(0, this.lines.length - 50_000);
    } finally {
      closeSync(fd);
    }
  }

  mark(): LogMark {
    this.poll();
    return { offset: this.lines.length, at: Date.now() };
  }

  /** Lines appended since the mark. */
  since(mark: LogMark): string[] {
    this.poll();
    return this.lines.slice(mark.offset).map((l) => l.text);
  }

  find(mark: LogMark, pattern: RegExp): string | undefined {
    return this.since(mark).find((line) => pattern.test(line));
  }

  async waitFor(
    mark: LogMark,
    pattern: RegExp,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.find(mark, pattern);
      if (hit !== undefined) return hit;
      if (Date.now() >= deadline || signal?.aborted) return undefined;
      await sleep(500, signal);
    }
  }
}

/** Lines that mean the gateway or a plugin hit something it should not. */
export const GATEWAY_TROUBLE_PATTERNS: RegExp[] = [
  /uncaught exception/i,
  /unhandled (promise )?rejection/i,
  /\bFATAL\b/,
  /gateway (is )?(exiting|shutting down)/i,
  /SIGABRT|SIGSEGV/,
];
