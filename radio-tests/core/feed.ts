/**
 * Checks on the plugin's read-only dashboard feed (`<plugin>.dashboard.snapshot`),
 * asked through the normal OpenClaw CLI. Nothing here transmits or changes
 * anything.
 */
import { execFile } from "node:child_process";
import { installedCliEnv, type CliResult } from "./gateway-cli.js";
import type { Outcome } from "./runner.js";

export type FeedAccount = {
  accountId: string;
  selfId?: string | null;
  own?: Record<string, unknown>;
  stations?: { total?: number; heard1h?: number; heard24h?: number };
  nodes?: Array<{ id: string; self?: boolean; lastHeard?: number; viaMqtt?: boolean }>;
};

export type FeedResult = { account: FeedAccount; stderr: string } | { problem: string; evidence?: string[] };

export type FeedReader = () => Promise<FeedResult>;

export function gatewayCall(bin: string, method: string, params: Record<string, unknown>, timeoutMs = 60_000): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(bin, ["gateway", "call", method, "--params", JSON.stringify(params), "--json"], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env: installedCliEnv() }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as unknown as { code: number }).code : null) : 0;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") + (err && code === null ? `\n${err.message}` : "") });
    });
  });
}

/** The CLI may print a line before the JSON. */
export function parseCliJson(stdout: string): unknown {
  for (let i = stdout.indexOf("{"); i >= 0; i = stdout.indexOf("{", i + 1)) {
    try {
      return JSON.parse(stdout.slice(i));
    } catch {
      // Not the start of the document.
    }
  }
  return undefined;
}

export function readFeedResult(res: CliResult, accountId: string): FeedResult {
  if (res.code !== 0) {
    return { problem: `the dashboard feed call exited ${res.code ?? "without a code"}`, evidence: [res.stderr.trim().slice(0, 300)] };
  }
  const doc = parseCliJson(res.stdout) as { accounts?: unknown } | undefined;
  if (!doc || !Array.isArray(doc.accounts)) return { problem: "the dashboard feed did not answer with accounts" };
  const account = (doc.accounts as FeedAccount[]).find((a) => a?.accountId === accountId);
  if (!account) return { problem: `the dashboard feed has no account "${accountId}"` };
  return { account, stderr: res.stderr };
}

const PRIVATE_FIELD = /^(lat|lon|lng|latitude|longitude|latitudeI|longitudeI|advLat|advLon|position|publicKey|publicKeyHex|pubkey|privateKey|psk|text|message)$/i;
/** The packet count per kind has a "text" entry, a plain number. A radio warning is a line the plugin writes itself, from numbers and the owner's own labels. */
const WARNING_TEXT = /(^|\.)warnings\.(open|past)\[\d+\]\.text$/;

/** Field paths that must not be in the feed: positions, keys, message text. */
export function privateFields(value: unknown, path = ""): string[] {
  if (typeof value === "string") {
    return /[0-9a-f]{64}/i.test(value) || /^[A-Za-z0-9+/]{43}=$/.test(value) ? [`${path} (looks like a key)`] : [];
  }
  if (Array.isArray(value)) return value.flatMap((v, i) => privateFields(v, `${path}[${i}]`));
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, v]) => {
    const at = path ? `${path}.${key}` : key;
    if (WARNING_TEXT.test(at) || (/^text$/i.test(key) && typeof v === "number")) return privateFields(v, at);
    return PRIVATE_FIELD.test(key) && v !== null && v !== undefined ? [at] : privateFields(v, at);
  });
}

/** A plugin that fails to load or register says so here, even when the call itself works. */
export function pluginErrors(stderr: string): string[] {
  return stderr.split("\n").filter((l) => /\bPlugin\w*Error\b/.test(l)).map((l) => l.trim().slice(0, 200));
}

/**
 * Largest number of stations with the same "last heard" moment. On a
 * reconnect the radio hands over its saved stations at once; a plugin that
 * takes that moment for a reception gives them all the same time.
 */
export function largestSameMoment(times: number[], windowS = 5): number {
  const sorted = times.filter((t) => Number.isFinite(t) && t > 0).sort((a, b) => a - b);
  let best = 0;
  for (let i = 0, j = 0; j < sorted.length; j++) {
    while (sorted[j]! - sorted[i]! > windowS) i++;
    best = Math.max(best, j - i + 1);
  }
  return best;
}

export type HeardStampOptions = {
  /** This many stations heard within the same 5 seconds is no coincidence on this network. */
  suspicious: number;
  nowMs?: number;
};

/** Saved stations must not look freshly heard after a gateway restart. */
export function heardStampOutcome(feed: FeedResult, opts: HeardStampOptions): Outcome {
  if ("problem" in feed) return { status: "FAIL", summary: feed.problem, evidence: feed.evidence };
  const nowS = (opts.nowMs ?? Date.now()) / 1000;
  const recent = (feed.account.nodes ?? []).filter((n) => !n.self && !n.viaMqtt && (n.lastHeard ?? 0) > nowS - 86_400);
  const same = largestSameMoment(recent.map((n) => n.lastHeard!));
  const evidence = [`${recent.length} station(s) heard in 24 h in the list, at most ${same} within the same 5 s`];
  if (same >= opts.suspicious) {
    return { status: "FAIL", summary: `${same} stations were "heard" within the same 5 seconds: saved stations got the time of a reconnect`, evidence };
  }
  return { status: "PASS", summary: recent.length ? "no saved station looks freshly heard" : "no station is shown as heard in the last 24 h, so none wrongly", evidence };
}

export type RadioReading = {
  noiseFloorDbm?: number;
  /** All packets, good and damaged. */
  received?: number;
  damaged?: number;
  ageMin?: number;
};

export type RadioLimits = { maxNoiseFloorDbm: number; maxDamagedPercent: number };

/** Fewer packets than this say nothing about a share. */
const MIN_PACKETS = 20;
const MAX_READING_AGE_MIN = 45;

export function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** What is wrong with the reception at the gateway radio. Empty when it is good enough for a fair test. */
export function radioProblems(r: RadioReading, limits: RadioLimits): string[] {
  const out: string[] = [];
  if (r.noiseFloorDbm !== undefined && r.noiseFloorDbm > limits.maxNoiseFloorDbm) {
    out.push(`noise floor ${r.noiseFloorDbm} dBm is above ${limits.maxNoiseFloorDbm} dBm`);
  }
  if (r.received !== undefined && r.damaged !== undefined && r.received >= MIN_PACKETS) {
    const share = (100 * r.damaged) / r.received;
    if (share > limits.maxDamagedPercent) out.push(`${share.toFixed(0)} % of ${r.received} packets were damaged (limit ${limits.maxDamagedPercent} %)`);
  }
  return out;
}

export function radioHealthOutcome(r: RadioReading, limits: RadioLimits): Outcome {
  const evidence = [
    `noise floor ${r.noiseFloorDbm ?? "not reported"}${r.noiseFloorDbm === undefined ? "" : " dBm"}, packets ${r.received ?? "?"} received, ${r.damaged ?? "?"} damaged, reading ${r.ageMin === undefined ? "of unknown age" : `${Math.round(r.ageMin)} min old`}`,
  ];
  if (r.noiseFloorDbm === undefined && r.received === undefined) {
    return { status: "INCONCLUSIVE", summary: "the gateway radio reports no noise floor and no packet counts", evidence };
  }
  if (r.ageMin === undefined || r.ageMin > MAX_READING_AGE_MIN) {
    return { status: "INCONCLUSIVE", summary: "the radio readings are old; is the gateway connected to its radio?", evidence };
  }
  const problems = radioProblems(r, limits);
  if (problems.length === 0) return { status: "PASS", summary: "reception at the gateway radio is good enough for a fair test", evidence };
  const siteWarning = `poor reception at the gateway radio: ${problems.join("; ")}. Lost frames in this run may come from the site, not from the plugin.`;
  return { status: "INCONCLUSIVE", summary: problems.join("; "), evidence, siteWarning };
}
