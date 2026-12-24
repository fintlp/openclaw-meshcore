import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TCPConnection } from "@liamcottle/meshcore.js";
import type { ResolvedMeshcoreAccount } from "./accounts.js";
import { getContactBookEntries } from "./contact-book.js";
import { withPacedSend } from "./pacing.js";
import { bytesToHex } from "./protocol.js";
import { assertOpsRateLimit, isTimeoutLike, withOpsTimeout } from "./repeater-ops.js";
import { SendRateLimitExceededError } from "./rate-limit.js";
import { pluginStateDir } from "./state-dir.js";

/**
 * Battery of the owner's remote nodes, off by default.
 *
 * ON AIR: a MeshCore node tells its battery only when it is asked. For each
 * watched node with askBattery, one small request goes out per day, answered or
 * not. It counts against the send limit and the airtime budget like a message,
 * and waits when they are used up. The time of the last question is on disk
 * before the request is sent, so a restart never asks again.
 *
 * The answer comes encrypted with the key both nodes share. A repeater answers
 * only a node on its access list, a companion only when its telemetry setting
 * allows it. The plugin never logs in and knows no password.
 */
const ASK_EVERY_MS = 24 * 3_600_000;
/** One node per look, so several nodes never cause a burst. */
export const REMOTE_BATTERY_TICK_MS = 10 * 60_000;
const ANSWER_TIMEOUT_MS = 30_000;
/** The node confirms the hand-over to its radio at once. */
const HAND_OVER_MS = 5_000;

/** Companion frame "sent", MeshCore Constants.ResponseCodes.Sent. */
const RESPONSE_SENT = 6;
const REQ_GET_TELEMETRY = 0x03;
/** The firmware inverts this byte: only the base values, no position and no other sensors. */
const ONLY_BASE_VALUES = 0xfe;
/** Bytes of the request as the pacing counts them. */
const REQUEST = new Uint8Array([REQ_GET_TELEMETRY, ONLY_BASE_VALUES, 0, 0, 0]);

const LPP_CHANNEL_SELF = 1;
const LPP_VOLTAGE = 116;

export type WatchedNode = { id: string; askBattery?: boolean };

type Entry = { askedAt: number; at?: number; mv?: number };
type State = Record<string, Entry>;

/** First 12 characters of the key, the form the warnings use. */
export function shortNodeId(id: string): string {
  return id.trim().replace(/^!/, "").toLowerCase().slice(0, 12);
}

let testDir: string | undefined;

/** @internal Test-only directory override. */
export function setRemoteBatteryDirForTests(dir: string | undefined): void {
  testDir = dir;
}

export function getRemoteBatteryPath(accountId: string): string {
  const base = join(testDir ?? pluginStateDir(), "meshcore-remote-battery");
  return accountId === "default" ? `${base}.json` : `${base}.${accountId}.json`;
}

/** Last question and last answer per node. Read-only. */
export function readRemoteBattery(accountId: string): State {
  const state: State = {};
  try {
    const raw = JSON.parse(readFileSync(getRemoteBatteryPath(accountId), "utf8")) as Record<string, Partial<Entry> | null>;
    for (const [id, entry] of Object.entries(raw ?? {})) {
      if (typeof entry?.askedAt !== "number") continue;
      const answered = typeof entry.at === "number" && typeof entry.mv === "number";
      state[id] = { askedAt: entry.askedAt, ...(answered ? { at: entry.at, mv: entry.mv } : {}) };
    }
  } catch {
    // none yet, or damaged: start again
  }
  return state;
}

function writeRemoteBattery(accountId: string, state: State): void {
  const path = getRemoteBatteryPath(accountId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/** The device's own voltage is the first value of every telemetry answer: channel, type, two bytes in 0.01 V. */
export function parseBatteryMv(answer: Uint8Array): number | undefined {
  if (answer.length < 4 || answer[0] !== LPP_CHANNEL_SELF || answer[1] !== LPP_VOLTAGE) {
    return undefined;
  }
  const mv = ((answer[2]! << 8) | answer[3]!) * 10;
  return mv > 0 ? mv : undefined;
}

type Connection = Pick<TCPConnection, "sendBinaryRequest" | "once" | "off">;

/** Send the request in turn with the messages of this account, then wait for the answer outside the queue. */
async function askBattery(account: ResolvedMeshcoreAccount, connection: Connection, publicKey: Uint8Array): Promise<number | undefined> {
  const { answer } = await withPacedSend(
    account.accountId,
    account.config.sendPacing as Record<string, unknown> | undefined,
    undefined,
    async (pace) => {
      await pace.beforeFrame(REQUEST.length);
      let onSent = () => {};
      let timer: ReturnType<typeof setTimeout> | undefined;
      // The library matches "sent" frames by order only, so no message may go out before this one is confirmed.
      const handedOver = new Promise<void>((resolve) => {
        onSent = resolve;
        timer = setTimeout(resolve, HAND_OVER_MS);
      });
      connection.once(RESPONSE_SENT, onSent);
      try {
        const answer = withOpsTimeout(connection.sendBinaryRequest(publicKey, REQUEST), ANSWER_TIMEOUT_MS, "battery question");
        await Promise.race([handedOver, answer.then(() => {}, () => {})]);
        return { answer };
      } finally {
        clearTimeout(timer);
        connection.off(RESPONSE_SENT, onSent);
        pace.afterFrame(REQUEST.length);
      }
    },
  );
  return parseBatteryMv(await answer);
}

/**
 * Ask one node whose turn it is. Resolves without an error when nothing is due,
 * the airtime is used up or no answer comes.
 */
export async function askNextRemoteBattery(params: {
  account: ResolvedMeshcoreAccount;
  connection: Connection;
  nodes: WatchedNode[];
  log: (line: string) => void;
  now?: number;
}): Promise<void> {
  const { account, log } = params;
  const { accountId } = account;
  const now = params.now ?? Date.now();
  const state = readRemoteBattery(accountId);
  const contacts = getContactBookEntries(accountId);
  const due = params.nodes
    .filter((node) => node.askBattery === true)
    .map((node) => {
      const id = shortNodeId(node.id);
      const key = node.id.trim().replace(/^!/, "").toLowerCase();
      const keys = new Map(contacts.map((entry) => [bytesToHex(entry.publicKey).toLowerCase(), entry.publicKey]));
      const matches = [...keys].filter(([hex]) => hex.startsWith(key));
      // Unknown to the node, or not unique: nothing to ask.
      return { id, publicKey: matches.length === 1 ? matches[0]![1] : undefined, askedAt: state[id]?.askedAt };
    })
    // A time in the future comes from a wrong clock and must not silence the question for good.
    .filter(({ publicKey, askedAt }) => publicKey && (askedAt === undefined || askedAt > now || now - askedAt >= ASK_EVERY_MS))
    .sort((a, b) => (a.askedAt ?? 0) - (b.askedAt ?? 0))[0];
  if (!due) {
    return;
  }
  try {
    assertOpsRateLimit(account, "battery question");
  } catch (err) {
    if (err instanceof SendRateLimitExceededError) return; // later, when there is airtime again
    throw err;
  }
  const watched = new Set(params.nodes.filter((node) => node.askBattery).map((node) => shortNodeId(node.id)));
  const kept = Object.fromEntries(Object.entries(state).filter(([id]) => watched.has(id)));
  const entry: Entry = { ...state[due.id], askedAt: now };
  writeRemoteBattery(accountId, { ...kept, [due.id]: entry });

  let mv: number | undefined;
  let reason = "no battery value in the answer";
  try {
    mv = await askBattery(account, params.connection, due.publicKey!);
  } catch (err) {
    reason = isTimeoutLike(err) ? "no answer" : err instanceof Error ? err.message : "refused by the node";
  }
  if (mv === undefined) {
    log(`[${accountId}] battery of watched node ${due.id}: ${reason}, next question in 24 hours`);
    return;
  }
  writeRemoteBattery(accountId, { ...kept, [due.id]: { ...entry, at: params.now ?? Date.now(), mv } });
  log(`[${accountId}] battery of watched node ${due.id}: ${(mv / 1000).toFixed(2)} V`);
}

/**
 * Look every 10 minutes while the radio link is up. Returns the stop function.
 * Every error stays in here: an unhandled one would end the whole gateway.
 */
export function startRemoteBattery(opts: {
  account: ResolvedMeshcoreAccount;
  connection: Connection;
  enabled: boolean;
  nodes: WatchedNode[] | undefined;
  log: (line: string) => void;
}): () => void {
  const nodes = opts.nodes ?? [];
  if (!opts.enabled || !nodes.some((node) => node.askBattery === true)) {
    return () => {};
  }
  let busy = false;
  let warned = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    askNextRemoteBattery({ account: opts.account, connection: opts.connection, nodes, log: opts.log })
      .then(() => {
        warned = false;
      })
      .catch((err: unknown) => {
        if (warned) return;
        warned = true;
        opts.log(`[${opts.account.accountId}] battery question not sent: ${err instanceof Error ? err.message : String(err)}`);
      })
      .catch(() => {}) // the log itself failed
      .finally(() => {
        busy = false;
      });
  }, REMOTE_BATTERY_TICK_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
