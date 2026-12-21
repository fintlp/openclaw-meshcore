/**
 * On-air checks for openclaw-meshcore. Each case sends at most a few short
 * DMs from the test peer to the gateway radio and reads the answer on air
 * (the peer's radio) and in gateway.log (read-only).
 *
 * MeshCore has no channel-key DM class (every DM is ECDH-encrypted to the
 * recipient and MAC-checked by the node), so there is no weak-DM case here.
 * Group channels stay receive-only and are never written to.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PeerAirtimeGuard } from "../core/airtime-guard.js";
import { finite, heardStampOutcome, pluginErrors, privateFields, radioHealthOutcome, type FeedReader } from "../core/feed.js";
import { openclawMessageSend } from "../core/gateway-cli.js";
import { readGatewayPid } from "../core/gateway-health.js";
import type { GatewayLogTail, LogMark } from "../core/log-tail.js";
import { GATEWAY_TROUBLE_PATTERNS } from "../core/log-tail.js";
import type { ReplayLedger } from "../core/replay-ledger.js";
import type { Outcome, TestCase } from "../core/runner.js";
import { SafetyStop, isValidUtf8, makeNonce, sleep, utf8Bytes } from "../core/util.js";
import type { HarnessConfig } from "./config.js";
import type { HeardMessage, MeshcorePeer } from "./peer.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** EU868 sub-band with the 10 % duty cycle, where MeshCore EU presets sit. */
const EU_10PCT_BAND_MHZ: [number, number] = [869.4, 869.65];

export type McContext = {
  cfg: HarnessConfig;
  peer: MeshcorePeer;
  tail: GatewayLogTail;
  guard: PeerAirtimeGuard;
  ledger: ReplayLedger;
  signal: AbortSignal;
  log: (line: string) => void;
  runStartedAt: number;
  gatewayPid?: number;
  /** The plugin's dashboard feed, through the OpenClaw CLI. */
  readFeed: FeedReader;
  timeScale: number;
  state: {
    dm?: { senderTimestamp: number; text: string; sentAt: number };
    answeredAt: number[];
  };
};

function ms(ctx: McContext, n: number): number {
  return n * ctx.timeScale;
}

function gwKey(ctx: McContext): string {
  return ctx.cfg.gateway.publicKey;
}

/** How the plugin names the peer in log lines: "!" + key hex (fingerprint = first 12 hex). */
function peerIdPattern(ctx: McContext): string {
  return `!${ctx.peer.publicKeyHex!.slice(0, 12)}[0-9a-f]*`;
}

function fingerprint(ctx: McContext): string {
  return `!${ctx.peer.publicKeyHex!.slice(0, 12)}`;
}

async function waitForReply(ctx: McContext, since: number, timeoutMs: number, match?: (h: HeardMessage) => boolean): Promise<HeardMessage | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !ctx.signal.aborted) {
    const hit = ctx.peer.textsFrom(gwKey(ctx), since).find((h) => (match ? match(h) : true));
    if (hit) return hit;
    await sleep(500, ctx.signal);
  }
  return undefined;
}

async function collectParts(ctx: McContext, since: number, firstTimeoutMs: number, quietMs: number, maxMs: number): Promise<HeardMessage[]> {
  const first = await waitForReply(ctx, since, firstTimeoutMs);
  if (!first) return [];
  const hardStop = Date.now() + maxMs;
  let last = Date.now();
  let count = 1;
  while (Date.now() < hardStop && Date.now() - last < quietMs && !ctx.signal.aborted) {
    await sleep(1_000, ctx.signal);
    const now = ctx.peer.textsFrom(gwKey(ctx), since).length;
    if (now !== count) {
      count = now;
      last = Date.now();
    }
  }
  return ctx.peer.textsFrom(gwKey(ctx), since);
}

/**
 * The host's pairing reply starts "OpenClaw: access not configured." and is
 * split at textChunkLimit, so the first part may not contain the word "pairing".
 */
const PAIRING_CHALLENGE = /pairing|access not configured/i;

/**
 * A pairing challenge instead of an agent reply means the peer is not paired
 * yet. Collect the parts for a few seconds and pull out the approve code.
 */
async function pairingNotice(ctx: McContext, first: HeardMessage, since: number): Promise<Outcome | undefined> {
  if (!PAIRING_CHALLENGE.test(first.text ?? "")) return undefined;
  await sleep(ms(ctx, 20_000), ctx.signal);
  const all = ctx.peer.textsFrom(gwKey(ctx), since).map((h) => h.text ?? "").join(" ");
  const code = /pairing approve meshcore (\S+)/i.exec(all)?.[1] ?? /code:?\s*([A-Z0-9]{4,12})/i.exec(all)?.[1];
  return {
    status: "INCONCLUSIVE",
    summary: `the peer is not paired yet: run \`openclaw pairing approve meshcore ${code ?? "CODE"}\`, then run again`,
  };
}

function containsNonce(h: HeardMessage, nonce: string): boolean {
  return h.text.toUpperCase().includes(nonce);
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** Sum of the gateway airtime ledger charges at or after `since` (ms). Read-only. */
export function ledgerChargedSince(doc: unknown, since: number): number | undefined {
  if (!doc || typeof doc !== "object") return undefined;
  const charges = (doc as { charges?: unknown }).charges;
  if (!Array.isArray(charges)) return undefined;
  let sum = 0;
  for (const c of charges) {
    if (Array.isArray(c) && typeof c[0] === "number" && typeof c[1] === "number" && c[0] >= since) sum += c[1];
  }
  return sum;
}

/** A syntactically valid MeshCore One reaction ("{emoji}\n{8 Crockford chars}"); the plugin treats the hash as opaque. */
export function mc1Reaction(emoji: string): string {
  const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";
  let hash = "";
  for (let i = 0; i < 8; i++) hash += alphabet[Math.floor(Math.random() * alphabet.length)];
  return `${emoji}\n${hash}`;
}

function agentPrompt(nonce: string, ask: string): string {
  return `RT ${nonce}: radio test from the owner's test node. ${ask}`;
}

async function sendDm(ctx: McContext, text: string, what: string, opts: { senderTimestamp?: number; attempt?: number } = {}): Promise<{ sentAt: number; mark: LogMark; senderTimestamp: number; flood: boolean }> {
  const mark = ctx.tail.mark();
  const sentAt = Date.now();
  const r = await ctx.peer.sendDm(gwKey(ctx), text, { ...opts, what });
  return { sentAt, mark, ...r };
}

function silenceOutcome(ctx: McContext, since: number, label: string): Outcome | undefined {
  const leaked = ctx.peer.textsFrom(gwKey(ctx), since);
  if (leaked.length > 0) {
    return { status: "FAIL", summary: `${label}: the gateway answered (${leaked.length} message(s)) but must not`, evidence: leaked.slice(0, 3).map((h) => JSON.stringify(h.text.slice(0, 60))) };
  }
  return undefined;
}

export const preflight: TestCase<McContext> = {
  id: "preflight",
  title: "Safety and readiness checks (no transmission)",
  covers: [],
  async run(ctx) {
    const p = ctx.peer;
    if (!p.publicKeyHex) return { status: "FAIL", summary: "peer did not report its public key" };
    if (p.publicKeyHex === gwKey(ctx)) {
      throw new SafetyStop("the peer radio is the gateway radio; disconnecting at once");
    }
    const evidence = [`peer ${p.publicKeyHex.slice(0, 12)} "${p.name}", ${p.freqMhz?.toFixed(3) ?? "?"} MHz, SF${p.radio.spreadingFactor} BW${p.radio.bandwidthHz / 1000} kHz CR4/${p.radio.codingRate}`];
    const f = p.freqMhz;
    if (f === undefined || f < EU_10PCT_BAND_MHZ[0] || f > EU_10PCT_BAND_MHZ[1]) {
      return { status: "FAIL", summary: `peer frequency ${f ?? "unknown"} MHz is outside 869.4-869.65 MHz; the airtime limits assume that sub-band`, evidence };
    }
    await p.refreshGatewayContact(gwKey(ctx));
    if (!p.gatewayContact) {
      return { status: "FAIL", summary: "the gateway radio is not in the peer's contacts; let the two nodes exchange adverts first (see RUNBOOK)", evidence };
    }
    evidence.push(`gateway contact "${p.gatewayContact.advName}", path ${p.gatewayContact.outPathLen < 0 ? "unknown (first DM floods)" : `${p.gatewayContact.outPathLen} hop(s)`}`);
    if (p.gatewayContact.outPathLen < 0 && ctx.cfg.limits.maxFloodSends === 0) {
      return { status: "FAIL", summary: "no direct path to the gateway and maxFloodSends is 0", evidence };
    }
    evidence.push(`gateway ${ctx.gatewayPid ? `pid ${ctx.gatewayPid}` : "pid unknown"}; log ${ctx.tail.path}`);
    return { status: "PASS", summary: "peer is a separate node in the EU 10 % sub-band and knows the gateway", evidence };
  },
};

export const radioHealth: TestCase<McContext> = {
  id: "radio-health",
  title: "Reception at the gateway radio is good enough for a fair test (no transmission)",
  covers: ["site"],
  async run(ctx) {
    const feed = await ctx.readFeed();
    if ("problem" in feed) return { status: "FAIL", summary: feed.problem, evidence: feed.evidence };
    const own = feed.account.own ?? {};
    const packets = (own.packets ?? {}) as Record<string, unknown>;
    const good = finite(packets.recv);
    const damaged = finite(packets.recvErrors);
    const at = Date.parse(String(own.statsAt ?? ""));
    return radioHealthOutcome({
      noiseFloorDbm: finite(own.noiseFloor),
      received: good === undefined || damaged === undefined ? undefined : good + damaged, // recv counts good packets only
      damaged,
      ageMin: Number.isNaN(at) ? undefined : (Date.now() - at) / 60_000,
    }, ctx.cfg.expect);
  },
};

export const heardStamps: TestCase<McContext> = {
  id: "heard-stamps",
  title: "Saved stations do not look freshly heard after a gateway restart (no transmission)",
  covers: ["restart"],
  async run(ctx) {
    // Adverts of three stations within 5 seconds do not happen by chance.
    return heardStampOutcome(await ctx.readFeed(), { suspicious: 3 });
  },
};

export const dashboardFeed: TestCase<McContext> = {
  id: "dashboard-feed",
  title: "Dashboard feed answers, is current and holds nothing private (no transmission)",
  covers: ["dashboard"],
  async run(ctx) {
    const feed = await ctx.readFeed();
    if ("problem" in feed) return { status: "FAIL", summary: feed.problem, evidence: feed.evidence };
    const errors = pluginErrors(feed.stderr);
    if (errors.length) return { status: "FAIL", summary: "a plugin reports an error while loading", evidence: errors };
    const leaks = privateFields(feed.account);
    if (leaks.length) return { status: "FAIL", summary: `${leaks.length} field(s) that do not belong in the feed`, evidence: leaks.slice(0, 5) };
    const { selfId, own, stations } = feed.account;
    if (selfId !== gwKey(ctx).slice(0, 12)) return { status: "FAIL", summary: `the feed names ${selfId ?? "no"} own node, expected the gateway radio` };
    // A MeshCore station counts as heard by its own adverts, so a DM from the peer changes nothing here.
    const evidence = [`connection ${String(own?.connectionState ?? "unknown")}, ${stations?.total ?? 0} station(s) known`];
    if (own?.connectionState !== "connected") return { status: "INCONCLUSIVE", summary: "the feed says the gateway is not connected to its radio", evidence };
    return { status: "PASS", summary: "the feed answers, names the right node and holds no positions, keys or texts", evidence };
  },
};

export const dm: TestCase<McContext> = {
  id: "dm",
  title: "DM round trip",
  covers: ["DM path"],
  async run(ctx) {
    const nonce = makeNonce();
    const text = agentPrompt(nonce, `Reply with only this code: ${nonce}`);
    const { sentAt, senderTimestamp, flood } = await sendDm(ctx, text, "dm");
    const reply = await waitForReply(ctx, sentAt, ms(ctx, ctx.cfg.limits.replyTimeoutSec * 1000));
    if (!reply) return { status: "INCONCLUSIVE", summary: `no reply within ${ctx.cfg.limits.replyTimeoutSec} s (frame lost, agent slow, or pairing missing)` };
    const unpaired = await pairingNotice(ctx, reply, sentAt);
    if (unpaired) return unpaired;
    ctx.state.answeredAt.push(sentAt);
    ctx.state.dm = { senderTimestamp, text, sentAt };
    ctx.ledger.add({ peer: ctx.peer.publicKeyHex!, gateway: gwKey(ctx), sentAt, text, frameId: senderTimestamp });
    await ctx.peer.refreshGatewayContact(gwKey(ctx));
    const evidence = [`sent ts ${senderTimestamp} (${flood ? "flood" : "direct"}); reply after ${((reply.at - sentAt) / 1000).toFixed(0)} s over ${reply.pathLen === 255 ? "direct" : `path ${reply.pathLen}`}; peer path to gateway now ${ctx.peer.gatewayContact?.outPathLen ?? "?"}`];
    return { status: "PASS", summary: containsNonce(reply, nonce) ? "DM in, reply out, nonce echoed" : "reply arrived; the agent did not repeat the code (wording only)", evidence };
  },
};

export const reactionIn: TestCase<McContext> = {
  id: "reaction-in",
  title: "Inbound reaction becomes a note, not a turn",
  covers: ["#137"],
  async run(ctx) {
    if (!ctx.state.dm) return { status: "SKIP", summary: "needs an answered DM first" };
    const { sentAt, mark } = await sendDm(ctx, mc1Reaction("👍"), "reaction");
    // The plugin logs "meshcore: reaction ..."; the gateway log file shows it as "[meshcore] reaction ...".
    const re = new RegExp(`(?:meshcore:|\\[meshcore\\]) reaction account=\\S+ fingerprint=${fingerprint(ctx)} \\(mc1\\) queued`, "i");
    const line = await ctx.tail.waitFor(mark, re, ms(ctx, 45_000), ctx.signal);
    await sleep(Math.max(0, ms(ctx, 60_000) - (Date.now() - sentAt)), ctx.signal);
    const leaked = silenceOutcome(ctx, sentAt, "reaction");
    if (leaked) return leaked;
    // Without reaction handling the host runs a normal agent turn; when the agent stays silent nothing goes on air,
    // but the host logs the turn. That turn is the failure this case exists to catch.
    const turnRe = new RegExp(`turn dispatched.*channel=meshcore messageId=mc-dm-${ctx.peer.publicKeyHex}-`, "i");
    const turn = ctx.tail.find(mark, turnRe);
    if (turn) return { status: "FAIL", summary: "the reaction started an agent turn (the agent sent no reply)", evidence: [turn.slice(0, 200)] };
    if (!line) return { status: "INCONCLUSIVE", summary: "no reaction line, no agent turn and no reply (frame not received?)" };
    return { status: "PASS", summary: "reaction queued for the session, no agent turn, no reply", evidence: [line] };
  },
};

export const chunking: TestCase<McContext> = {
  id: "chunking",
  title: "Long reply: byte-accurate chunks, valid UTF-8, numbered",
  covers: ["chunking"],
  async run(ctx) {
    const nonce = makeNonce();
    const text = agentPrompt(nonce, `Reply with the NATO alphabet Alfa to Zulu, one word per line, each line starting with ${nonce}.`);
    const { sentAt } = await sendDm(ctx, text, "chunking");
    const parts = await collectParts(ctx, sentAt, ms(ctx, ctx.cfg.limits.replyTimeoutSec * 1000), ms(ctx, 60_000), ms(ctx, 600_000));
    if (parts.length === 0) return { status: "INCONCLUSIVE", summary: "no reply" };
    ctx.state.answeredAt.push(sentAt);
    const limit = ctx.cfg.expect.textChunkLimit;
    const evidence = parts.map((h) => `${utf8Bytes(h.text)} B: ${JSON.stringify(h.text.slice(0, 14))}`);
    const tooBig = parts.filter((h) => utf8Bytes(h.text) > limit);
    if (tooBig.length) return { status: "FAIL", summary: `${tooBig.length} part(s) over ${limit} B`, evidence };
    const broken = parts.filter((h) => h.text.includes("�") || !isValidUtf8(Buffer.from(h.text, "utf8")));
    if (broken.length) return { status: "FAIL", summary: `${broken.length} part(s) carry a replacement character (split inside a UTF-8 character?)`, evidence };
    if (ctx.cfg.expect.chunkNumbering && parts.length > 1) {
      const nums = parts.map((h) => /^\[(\d+)\/(\d+)\] /.exec(h.text));
      if (nums.some((m) => !m)) return { status: "FAIL", summary: "chunkNumbering is on but a part has no [i/n] prefix", evidence };
      const total = Number(nums[0]![2]);
      const seen = new Set(nums.map((m) => Number(m![1])));
      if (seen.size !== total || parts.length !== total) {
        return { status: "FAIL", summary: `numbered ${total} parts, heard ${parts.length}`, evidence };
      }
    }
    if (parts.length < 2) return { status: "INCONCLUSIVE", summary: "the reply fit in one packet; chunking not exercised", evidence };
    return { status: "PASS", summary: `${parts.length} parts, all at most ${limit} B${ctx.cfg.expect.chunkNumbering ? ", numbered and complete" : ""}`, evidence };
  },
};

export const ping: TestCase<McContext> = {
  id: "ping",
  title: "Native !ping answered by the plugin (no agent turn)",
  covers: ["commandPingAllowFrom"],
  optIn: "ping",
  async run(ctx) {
    const { sentAt } = await sendDm(ctx, "!ping", "ping");
    const reply = await waitForReply(ctx, sentAt, ms(ctx, 90_000));
    if (!reply) return { status: "INCONCLUSIVE", summary: "no pong within 90 s (is the peer's full key in commandPingAllowFrom?)" };
    if (!/^pong\b/.test(reply.text)) return { status: "FAIL", summary: "the reply to !ping is not a pong (went to the agent?)", evidence: [JSON.stringify(reply.text.slice(0, 60))] };
    return { status: "PASS", summary: `pong after ${((reply.at - sentAt) / 1000).toFixed(0)} s`, evidence: [reply.text] };
  },
};

export const replayFresh: TestCase<McContext> = {
  id: "replay-fresh",
  title: "Same timestamp and text again (sender retry or replay inside 24 h): dropped, no turn",
  covers: ["durability dedupe", "#140"],
  async run(ctx) {
    const d = ctx.state.dm;
    if (!d) return { status: "SKIP", summary: "needs the DM from the dm case" };
    const { sentAt, mark } = await sendDm(ctx, d.text, "replay-fresh", { senderTimestamp: d.senderTimestamp, attempt: 1 });
    const re = new RegExp(`drop (duplicate inbound|replayed DM) \\(sender ${peerIdPattern(ctx)} ts ${d.senderTimestamp}`, "i");
    const line = await ctx.tail.waitFor(mark, re, ms(ctx, 60_000), ctx.signal);
    await sleep(Math.max(0, ms(ctx, 90_000) - (Date.now() - sentAt)), ctx.signal);
    const leaked = silenceOutcome(ctx, sentAt, "repeated DM");
    if (leaked) return leaked;
    if (!line) return { status: "INCONCLUSIVE", summary: "no drop line and no reply (the gateway radio dropped it before the plugin?)" };
    return { status: "PASS", summary: "dropped by the plugin, no reply", evidence: [line] };
  },
};

export const replayOld: TestCase<McContext> = {
  id: "replay-24h",
  title: "Replay of a DM from an earlier run, more than 24 h old: dropped, no turn",
  covers: ["#140"],
  async run(ctx) {
    const entry = ctx.ledger.pick(ctx.peer.publicKeyHex!, gwKey(ctx), 24.5 * HOUR, 29 * DAY);
    if (!entry) return { status: "SKIP", summary: "no DM 24.5 h to 29 days old in the replay ledger; this run recorded one, replay it on a run tomorrow" };
    const { sentAt, mark } = await sendDm(ctx, entry.text, "replay-24h", { senderTimestamp: entry.frameId, attempt: 2 });
    ctx.ledger.markReplayed(entry);
    const replayRe = new RegExp(`drop replayed DM \\(sender ${peerIdPattern(ctx)} ts ${entry.frameId}`, "i");
    const dupRe = new RegExp(`drop duplicate inbound \\(sender ${peerIdPattern(ctx)} ts ${entry.frameId}`, "i");
    const line = await ctx.tail.waitFor(mark, new RegExp(`${replayRe.source}|${dupRe.source}`, "i"), ms(ctx, 60_000), ctx.signal);
    await sleep(Math.max(0, ms(ctx, 90_000) - (Date.now() - sentAt)), ctx.signal);
    const age = `${((Date.now() - entry.sentAt) / HOUR).toFixed(1)} h old`;
    const leaked = silenceOutcome(ctx, sentAt, `replay of a DM ${age}`);
    if (leaked) return leaked;
    if (!line) return { status: "INCONCLUSIVE", summary: `replayed ts ${entry.frameId} (${age}): no drop line and no reply` };
    if (replayRe.test(line)) return { status: "PASS", summary: `replay of a DM ${age} dropped as a replay`, evidence: [line] };
    return { status: "PASS", summary: `replay of a DM ${age} dropped by durability dedupe`, evidence: [line] };
  },
};

export const cliFullKey: TestCase<McContext> = {
  id: "cli-full-key-dm",
  title: "Operator DM to the peer's full key via `openclaw message send`",
  covers: ["#135"],
  optIn: "cli",
  async run(ctx) {
    const nonce = makeNonce();
    const since = Date.now();
    const res = await openclawMessageSend({ bin: ctx.cfg.openclawBin, channel: "meshcore", account: ctx.cfg.gateway.accountId, target: `!${ctx.peer.publicKeyHex}`, message: `RT ${nonce} full-key DM` });
    if (res.code !== 0) return { status: "FAIL", summary: `openclaw message send exited ${res.code}`, evidence: [res.stderr.trim().slice(0, 300)] };
    const got = await waitForReply(ctx, since, ms(ctx, 120_000), (h) => containsNonce(h, nonce));
    if (!got) return { status: "INCONCLUSIVE", summary: "the CLI reported success, the peer heard nothing within 120 s" };
    return { status: "PASS", summary: "full-key DM delivered to the right node", evidence: [JSON.stringify(got.text)] };
  },
};

export const airtimeLedger: TestCase<McContext> = {
  id: "airtime-ledger",
  title: "Gateway airtime ledger covers every reply heard on air",
  covers: ["#138", "#139"],
  async run(ctx) {
    const heard = ctx.peer.textsFrom(gwKey(ctx), ctx.runStartedAt);
    if (heard.length === 0) return { status: "SKIP", summary: "no gateway DM heard in this run" };
    const observedMs = heard.reduce((s, h) => s + ctx.peer.airtimeMs(utf8Bytes(h.text)), 0);
    const doc = readJson(join(ctx.cfg.gateway.stateDir, `meshcore-airtime-${ctx.cfg.gateway.accountId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`));
    const charged = ledgerChargedSince(doc, ctx.runStartedAt - 5_000);
    if (charged === undefined) return { status: "INCONCLUSIVE", summary: "gateway airtime ledger not readable (airtimeBudget off?)" };
    const ratio = charged / observedMs;
    const evidence = [`heard ${heard.length} gateway DM(s), ~${(observedMs / 1000).toFixed(1)} s on air; ledger charged ${(charged / 1000).toFixed(1)} s since run start (other traffic and flood weighting count too)`];
    if (ratio < 0.9) return { status: "FAIL", summary: `ledger charged only ${(ratio * 100).toFixed(0)} % of the airtime heard`, evidence };
    return { status: "PASS", summary: `ledger covers the heard airtime (${(ratio * 100).toFixed(0)} %)`, evidence };
  },
};

export const turnBudget: TestCase<McContext> = {
  id: "turn-budget",
  title: "Per-sender turn budget stops answering after the cap",
  covers: ["#123", "#138"],
  optIn: "stress",
  async run(ctx) {
    const windowMs = 10 * 60_000;
    const cap = ctx.cfg.expect.perSenderTurns;
    const prior = ctx.state.answeredAt.filter((t) => Date.now() - t < windowMs).length;
    const toSend = Math.max(1, cap - prior + 1);
    const dropRe = new RegExp(`drop inbound turn \\((sender|account) budget\\) account=\\S+ fingerprint=${fingerprint(ctx)}|send rate limit|airtime budget`, "i");
    const mark = ctx.tail.mark();
    let answered = 0;
    let dropLine: string | undefined;
    for (let i = 1; i <= toSend && !ctx.signal.aborted; i++) {
      const since = Date.now();
      await ctx.peer.sendDm(gwKey(ctx), agentPrompt(makeNonce(), `Budget test ${i}/${toSend}. Reply only: ok`), { what: `turn-budget ${i}/${toSend}` });
      const reply = await waitForReply(ctx, since, ms(ctx, ctx.cfg.limits.replyTimeoutSec * 1000));
      if (reply) {
        answered += 1;
        ctx.state.answeredAt.push(since);
        await sleep(ms(ctx, 30_000), ctx.signal);
      }
      dropLine = ctx.tail.find(mark, dropRe);
      if (dropLine) break;
    }
    const evidence = [`turns answered earlier in the window ${prior}, in this case ${answered}, cap ${cap}`];
    if (dropLine) evidence.push(dropLine);
    if (prior + answered > cap) return { status: "FAIL", summary: `answered ${prior + answered} turns in 10 min, cap is ${cap}`, evidence };
    if (!dropLine) return { status: "INCONCLUSIVE", summary: "cap not reached or no drop line seen", evidence };
    return { status: "PASS", summary: `stopped at ${prior + answered} turns with a budget line`, evidence };
  },
};

export const ALL_CASES: TestCase<McContext>[] = [preflight, radioHealth, heardStamps, dm, dashboardFeed, reactionIn, chunking, ping, replayFresh, replayOld, cliFullKey, airtimeLedger, turnBudget];

/** The checks that transmit nothing: --dry-run. */
export const SILENT_CASES: TestCase<McContext>[] = [preflight, radioHealth, heardStamps, dashboardFeed];

export async function betweenCases(ctx: McContext, troubleMark: LogMark): Promise<void> {
  await sleep(ctx.cfg.limits.pauseBetweenCasesSec * 1000, ctx.signal);
  const trouble = ctx.tail.since(troubleMark).find((l) => GATEWAY_TROUBLE_PATTERNS.some((re) => re.test(l)));
  if (trouble) throw new SafetyStop(`gateway.log shows trouble: ${trouble.slice(0, 200)}`);
  if (ctx.gatewayPid) {
    const now = await readGatewayPid(ctx.cfg.gateway.launchdLabel);
    if (now.pid !== ctx.gatewayPid) throw new SafetyStop(`gateway process changed (${ctx.gatewayPid} -> ${now.pid ?? "none"}): stopping`);
  }
}
