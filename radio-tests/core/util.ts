/**
 * Small helpers for the radio test harness. Shared by openclaw-meshtastic and
 * openclaw-meshcore (radio-tests/core is kept identical in both repos).
 */
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Six uppercase letters/digits without look-alikes, for matching replies. */
export function makeNonce(): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(6);
  let out = "";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** True when the bytes are valid UTF-8 (a chunk split inside a character is not). */
export function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function formatMs(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

/** Thrown when a safety rule forbids the next step. Stops the whole run. */
export class SafetyStop extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafetyStop";
  }
}
