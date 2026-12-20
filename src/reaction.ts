/**
 * Emoji reactions sent by MeshCore companion apps.
 *
 * MeshCore has no reaction field on the wire: apps send a reaction as an
 * ordinary text message in an agreed text format. Without detection the
 * plugin hands such a frame to the agent as a DM and starts a full turn.
 * Two formats are in use (verified Dec 2026):
 *
 * - MeshCore One (also parsed by meshcore-open), docs/Reactions.md:
 *     DM:    "{emoji}\n{hash}"
 *     group: "@[{sender}]{emoji}\n{hash}"  (and the older "{emoji}@[{sender}]\n{hash}")
 *   hash = 8 chars of Crockford Base32 (first 5 bytes of a SHA-256 over the
 *   target message text and its sender timestamp).
 * - meshcore-open's own compact form: "r:{4 hex hash}:{2 hex emoji index}",
 *   where the index points into the app's emoji list (not reproduced here).
 */

export type MeshcoreReaction = {
  /** The emoji when the format carries it; undefined for the index form. */
  emoji?: string;
  /** Opaque hash of the target message, as sent. */
  targetHash: string;
  format: "mc1" | "meshcore-open";
  /** Group only: the sender name written in the message text. Unverified. */
  claimedName?: string;
};

const EMOJI_PARTS =
  /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}‍︎️⃣]/gu;
const MAX_EMOJI_BYTES = 32;

/** A short pure-emoji string: sender-controlled text that may reach a system event. */
export function isReactionEmoji(text: string): boolean {
  if (!text || Buffer.byteLength(text, "utf8") > MAX_EMOJI_BYTES) {
    return false;
  }
  if (!/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(text)) {
    return false;
  }
  return text.replace(EMOJI_PARTS, "") === "";
}

// Crockford Base32 alphabet without I, L, O, U; parsers accept substitutions.
const MC1_HASH = "[0-9a-tv-zA-TV-Z]{8}";
const MC1_DM = new RegExp(`^([^\\n@]+)\\n(${MC1_HASH})$`, "u");
const MC1_GROUP = new RegExp(`^@\\[([^\\]\\n]{0,64})\\]([^\\n@]+)\\n(${MC1_HASH})$`, "u");
const MC1_GROUP_LEGACY = new RegExp(`^([^\\n@]+)@\\[([^\\]\\n]{0,64})\\]\\n(${MC1_HASH})$`, "u");
const MESHCORE_OPEN = /^r:([0-9a-f]{4}):([0-9a-f]{2})$/;

/** Returns the reaction when the whole body is one of the known formats, else null. Pure. */
export function parseMeshcoreReaction(body: string, isGroup: boolean): MeshcoreReaction | null {
  if (!body || body.length > 200) {
    return null;
  }
  if (isGroup) {
    // Group text arrives as "<sender name>: <body>"; the reaction is the body.
    const prefix = /^([^\n:]{1,32}): /u.exec(body);
    const claimed = prefix ? { claimedName: prefix[1]! } : {};
    body = prefix ? body.slice(prefix[0].length) : body;
    const g = MC1_GROUP.exec(body);
    if (g && isReactionEmoji(g[2]!)) {
      return { emoji: g[2]!, targetHash: g[3]!.toLowerCase(), format: "mc1", ...claimed };
    }
    const legacy = MC1_GROUP_LEGACY.exec(body);
    if (legacy && isReactionEmoji(legacy[1]!)) {
      return { emoji: legacy[1]!, targetHash: legacy[3]!.toLowerCase(), format: "mc1", ...claimed };
    }
    const groupOpen = MESHCORE_OPEN.exec(body);
    return groupOpen ? { targetHash: groupOpen[1]!, format: "meshcore-open", ...claimed } : null;
  }
  const open = MESHCORE_OPEN.exec(body);
  if (open) {
    return { targetHash: open[1]!, format: "meshcore-open" };
  }
  const dm = MC1_DM.exec(body);
  if (dm && isReactionEmoji(dm[1]!)) {
    return { emoji: dm[1]!, targetHash: dm[2]!.toLowerCase(), format: "mc1" };
  }
  return null;
}

/** System event text the agent sees on its next turn. Metadata plus the validated emoji only. */
export function formatMeshcoreReactionNote(params: {
  reaction: MeshcoreReaction;
  senderNodeId: string;
}): string {
  const what = params.reaction.emoji ?? "an emoji";
  return `MeshCore reaction: ${what} from ${shortNodeId(params.senderNodeId)} on msg hash ${params.reaction.targetHash}. A reaction, not a message: no reply is expected.`;
}

/** "!" plus the first 12 hex chars (6-byte prefix), the form MeshCore logs and apps show. */
function shortNodeId(nodeId: string): string {
  return nodeId.startsWith("!") ? nodeId.slice(0, 13) : nodeId.slice(0, 12);
}
