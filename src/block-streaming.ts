import { resolveChannelStreamingBlockEnabled } from "openclaw/plugin-sdk/channel-outbound";

/**
 * Per-channel block streaming switch. `streaming.block.enabled` (the host's
 * channel config shape since OpenClaw 2026.10.5) wins; the older top-level
 * `blockStreaming` boolean, still accepted by this channel's schema, is the
 * fallback.
 *
 * Returns the value for replyOptions.disableBlockStreaming: `true` when the
 * operator turned block streaming off, `false` when they turned it on, and
 * `undefined` when nothing is set, so the host default applies.
 */
export function resolveMeshcoreDisableBlockStreaming(
  config: { streaming?: unknown; blockStreaming?: boolean } | null | undefined,
): boolean | undefined {
  const fromStreaming = resolveChannelStreamingBlockEnabled(config);
  const enabled =
    typeof fromStreaming === "boolean"
      ? fromStreaming
      : typeof config?.blockStreaming === "boolean"
        ? config.blockStreaming
        : undefined;
  return typeof enabled === "boolean" ? !enabled : undefined;
}
