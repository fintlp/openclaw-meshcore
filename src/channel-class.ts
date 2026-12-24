import { createHash } from "node:crypto";
import {
  resolveAllowlistProviderRuntimeGroupPolicy,
  resolveDefaultGroupPolicy,
} from "openclaw/plugin-sdk/runtime-group-policy";
import type { ResolvedMeshcoreAccount } from "./accounts.js";
import { formatMeshcoreChannelTarget } from "./normalize.js";
import { resolveMeshcoreEffectiveGroupMatch } from "./policy.js";
import type { CoreConfig, MeshcoreProbeChannel } from "./types.js";

/**
 * Channel key classes (#131, port of openclaw-meshtastic #83).
 *
 * MeshCore group channels use a 16 byte secret. Some secrets are known to
 * everyone (meshcore-dev/MeshCore docs/companion_protocol.md):
 *
 * - "public-key": the built-in public channel key 8b3387e9c5cdea6ac9e5edbaa115cd72.
 * - "hashtag": the first 16 bytes of SHA-256("#name"). Anyone who knows or
 *   guesses the name can derive the key.
 * - "zero-secret": all 16 bytes are zero. A named slot with a zero secret is
 *   readable by every node.
 * - "private": any other 16 byte secret.
 * - "unknown": the node sent no secret or a malformed one. The plugin cannot
 *   tell whether the key is public, so it fails closed for warnings: an
 *   admitted unknown channel is warned about and listed with the open ones.
 *
 * The plugin reads each secret once on connect, classifies it, and keeps only
 * the label and the name. The secret itself is never stored, logged or
 * written to disk.
 */
export type MeshcoreChannelKeyClass = "public-key" | "hashtag" | "zero-secret" | "private" | "unknown";

export type MeshcoreChannelAccess = "open" | "private" | "unknown";

export type MeshcoreChannelLabel = {
  index: number;
  /** Channel name as the node reports it, cleaned for display. */
  name: string;
  keyClass: MeshcoreChannelKeyClass;
  access: MeshcoreChannelAccess;
};

/** The built-in MeshCore public channel key (companion_protocol.md, Secret Field). */
export const MESHCORE_PUBLIC_CHANNEL_KEY_HEX = "8b3387e9c5cdea6ac9e5edbaa115cd72";

const SECRET_LENGTH = 16;
const MAX_NAME_LENGTH = 32;

function hexOf(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

function hashtagKeyHex(name: string): string {
  return createHash("sha256").update(name, "utf8").digest("hex").slice(0, SECRET_LENGTH * 2);
}

/**
 * Cleans a channel name from the node for display: drops NUL padding and
 * control characters, trims, caps the length. Never throws.
 */
export function cleanMeshcoreChannelName(raw: unknown): string {
  if (typeof raw !== "string") {
    return "";
  }
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_NAME_LENGTH);
}

/** Copies a secret into a fresh 16 byte array, or undefined when it is malformed. */
function readSecret(raw: unknown): Uint8Array | undefined {
  try {
    let bytes: ArrayLike<unknown> | undefined;
    if (raw instanceof Uint8Array || Array.isArray(raw)) {
      bytes = raw;
    } else if (ArrayBuffer.isView(raw)) {
      bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    }
    if (!bytes || bytes.length !== SECRET_LENGTH) {
      return undefined;
    }
    const copy = new Uint8Array(SECRET_LENGTH);
    for (let i = 0; i < SECRET_LENGTH; i++) {
      const value = bytes[i];
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 255) {
        copy.fill(0);
        return undefined;
      }
      copy[i] = value;
    }
    return copy;
  } catch {
    return undefined;
  }
}

/**
 * Names whose SHA-256 could be the hashtag key: as given, with a leading "#",
 * and lower case. Tried on the raw name from the node (only NUL padding
 * removed) and on the cleaned display name, so a stored name with spaces or
 * other characters the display cleanup strips is still detected.
 */
function hashtagCandidates(rawName: unknown): string[] {
  if (typeof rawName !== "string") {
    return [];
  }
  const names = new Set([rawName, rawName.replace(/\u0000+$/u, ""), cleanMeshcoreChannelName(rawName)]);
  const out = new Set<string>();
  for (const name of names) {
    if (!name) {
      continue;
    }
    const base = name.startsWith("#") ? name : `#${name}`;
    out.add(name);
    out.add(base);
    out.add(base.toLowerCase());
  }
  return Array.from(out);
}

/**
 * Classifies a channel secret. The input is not kept; the caller should drop
 * its own reference afterwards. Never throws.
 */
export function classifyMeshcoreChannelSecret(params: {
  /** Raw name as the node reports it; it is not cleaned before hashing. */
  name: unknown;
  secret: unknown;
}): MeshcoreChannelKeyClass {
  const secret = readSecret(params.secret);
  if (!secret) {
    return "unknown";
  }
  try {
    if (secret.every((byte) => byte === 0)) {
      return "zero-secret";
    }
    const hex = hexOf(secret);
    if (hex === MESHCORE_PUBLIC_CHANNEL_KEY_HEX) {
      return "public-key";
    }
    if (hashtagCandidates(params.name).some((candidate) => hashtagKeyHex(candidate) === hex)) {
      return "hashtag";
    }
    return "private";
  } catch {
    return "unknown";
  } finally {
    secret.fill(0);
  }
}

export function accessForKeyClass(keyClass: MeshcoreChannelKeyClass): MeshcoreChannelAccess {
  if (keyClass === "private") {
    return "private";
  }
  if (keyClass === "unknown") {
    return "unknown";
  }
  return "open";
}

/**
 * Builds the label for one ChannelInfo reply. Only the index, the cleaned
 * name and the class survive; the secret is not part of the result.
 */
export function labelMeshcoreChannel(params: {
  index: number;
  name: unknown;
  secret: unknown;
}): MeshcoreChannelLabel {
  // Classify on the raw name; clean it only for display.
  const keyClass = classifyMeshcoreChannelSecret({ name: params.name, secret: params.secret });
  const name = cleanMeshcoreChannelName(params.name);
  return { index: params.index, name, keyClass, access: accessForKeyClass(keyClass) };
}

const KEY_CLASS_TEXT: Record<MeshcoreChannelKeyClass, string> = {
  "public-key": "uses the built-in public key",
  hashtag: "uses a key derived from its hashtag name",
  "zero-secret": "uses an all-zero secret",
  private: "uses a private key",
  unknown: "key could not be read",
};

export function describeMeshcoreChannelKeyClass(keyClass: MeshcoreChannelKeyClass): string {
  return KEY_CLASS_TEXT[keyClass];
}

/**
 * The group policy that admission applies: the account's own value, else the
 * host's rules for a missing one.
 */
export function resolveMeshcoreRuntimeGroupPolicy(params: {
  cfg: CoreConfig;
  account: ResolvedMeshcoreAccount;
}): "open" | "allowlist" | "disabled" {
  return resolveAllowlistProviderRuntimeGroupPolicy({
    providerConfigPresent: params.cfg.channels?.meshcore !== undefined,
    groupPolicy: params.account.config.groupPolicy,
    defaultGroupPolicy: resolveDefaultGroupPolicy(params.cfg),
  }).groupPolicy;
}

/**
 * Which listened channels the group policy admits, using the same rules as
 * inbound admission: "disabled" admits none, "open" admits every listened
 * channel, "allowlist" admits channels with an enabled entry (or "*") in the
 * effective groups map.
 */
export function resolveMeshcoreAdmittedChannelIndexes(params: {
  cfg: CoreConfig;
  account: ResolvedMeshcoreAccount;
}): number[] {
  const { cfg, account } = params;
  const groupPolicy = resolveMeshcoreRuntimeGroupPolicy({ cfg, account });
  if (groupPolicy === "disabled") {
    return [];
  }
  const listened = Array.from(new Set(account.config.channels ?? [0]));
  if (groupPolicy === "open") {
    return listened;
  }
  return listened.filter((index) => {
    const match = resolveMeshcoreEffectiveGroupMatch({
      cfg,
      account,
      target: formatMeshcoreChannelTarget(index),
    });
    return (
      match.allowed &&
      match.groupConfig?.enabled !== false &&
      match.wildcardConfig?.enabled !== false
    );
  });
}

/** True for labels that get the open-channel warning: open keys and keys that could not be read. */
export function isMeshcoreChannelWarned(label: Pick<MeshcoreChannelLabel, "access">): boolean {
  return label.access === "open" || label.access === "unknown";
}

/**
 * Admitted channels whose key is open or could not be read. Empty when groups
 * are disabled or no labels are known.
 */
export function resolveMeshcoreAdmittedOpenChannels(params: {
  cfg: CoreConfig;
  account: ResolvedMeshcoreAccount;
  labels: readonly MeshcoreChannelLabel[] | undefined;
}): MeshcoreChannelLabel[] {
  const labels = params.labels ?? [];
  if (labels.length === 0) {
    return [];
  }
  const admitted = new Set(resolveMeshcoreAdmittedChannelIndexes(params));
  return labels.filter((label) => isMeshcoreChannelWarned(label) && admitted.has(label.index));
}

/** One warning line per admitted open or unreadable channel. Contains no key material. */
export function formatMeshcoreOpenChannelWarning(
  accountId: string,
  label: MeshcoreChannelLabel,
): string {
  const named = label.name ? ` "${label.name}"` : "";
  if (label.access === "unknown") {
    return (
      `[${accountId}] ${formatMeshcoreChannelTarget(label.index)}${named} has a key the plugin ` +
      `could not read, so it is treated as open: any node in range may be able to read it ` +
      `and post here as any sender. Group messages stay receive-only.`
    );
  }
  return (
    `[${accountId}] ${formatMeshcoreChannelTarget(label.index)}${named} is open: it ` +
    `${describeMeshcoreChannelKeyClass(label.keyClass)}, so any node in range can read it ` +
    `and post here as any sender. Group messages stay receive-only.`
  );
}

/**
 * Status view of the listened channels: label plus whether the group policy
 * admits it. Channels the node did not report are left out. Never throws.
 */
export function describeMeshcoreListenedChannels(params: {
  cfg: CoreConfig;
  account: ResolvedMeshcoreAccount;
  labels: readonly MeshcoreChannelLabel[] | undefined;
}): { channels: MeshcoreProbeChannel[]; openGroups: string[] } {
  try {
    const labels = params.labels ?? [];
    const listened = new Set(params.account.config.channels ?? [0]);
    const admitted = new Set(resolveMeshcoreAdmittedChannelIndexes(params));
    const channels = labels
      .filter((label) => listened.has(label.index))
      .map((label) => ({
        target: formatMeshcoreChannelTarget(label.index),
        name: label.name,
        access: label.access,
        keyClass: label.keyClass,
        admitted: admitted.has(label.index),
      }));
    const openGroups = channels
      .filter((channel) => channel.admitted && isMeshcoreChannelWarned(channel))
      .map((channel) => channel.target);
    return { channels, openGroups };
  } catch {
    return { channels: [], openGroups: [] };
  }
}
