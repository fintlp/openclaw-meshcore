import type { ChannelConfigUiHint } from "openclaw/plugin-sdk/core";

export const meshcoreChannelConfigUiHints = {
  "": {
    label: "MeshCore",
    help: "MeshCore mesh channel via Companion TCP protocol (port 5000). Receive-only for groups; direct messages support full two-way communication.",
  },
  transport: {
    label: "MeshCore Transport",
    help: 'Connection mode: "tcp" (Companion TCP protocol, port 5000).',
  },
  host: {
    label: "MeshCore Host",
    help: "Hostname or IP for TCP connection. Optional port suffix (host:5000) is supported.",
  },
  port: {
    label: "MeshCore Port",
    help: "Port for TCP transport (default 5000). Ignored when host includes a port.",
  },
  channels: {
    label: "MeshCore Mesh Channels",
    help: "Mesh channel indices (0-7) to listen for broadcast messages.",
  },
  dmPolicy: {
    label: "MeshCore DM Policy",
    help: 'Direct message access control ("pairing" recommended). "open" requires channels.meshcore.allowFrom=["*"].',
  },
  groupPolicy: {
    label: "MeshCore Group Policy",
    help: 'Broadcast channel access control. "disabled" (default) drops all inbound group messages with a log line. "allowlist" requires channels.meshcore.groups keys such as "channel:0".',
  },
  textChunkLimit: {
    label: "MeshCore Text Chunk Limit",
    help: "Maximum UTF-8 bytes per outbound mesh text message. Values above 127 are clamped to 127 because the node firmware kicks the TCP companion session on oversized frames. Default 127; long replies are split into numbered chunks.",
  },
  chunkNumbering: {
    label: "Chunk Numbering",
    help: "When true (default), multi-chunk DM replies are prefixed with [n/N]. The prefix is budgeted inside the chunk limit so it never pushes a frame over the wire cap. Single-chunk replies are never prefixed.",
  },
  sendPacing: {
    label: "Send Pacing",
    help: "Outbound chunk pacing: delays between multi-chunk sends by the estimated LoRa frame airtime plus a safety margin, so the node can drain its tx queue. Default enabled; single-chunk sends are unaffected.",
  },
  sendRateLimit: {
    label: "Send Rate Limit",
    help: "Flood guard: caps outbound airtime packets per rolling window. Default follows airtimeBudget: the full-size packets that fit in its share of the window (34 per 10 minutes on EU narrow), or 20 with airtimeBudget off. An explicit maxSends wins. Refuses with a retry hint when tripped. Set enabled:false to disable.",
  },
  airtimeBudget: {
    label: "Airtime Budget",
    help: "Charges every sent packet its real LoRa time on air, computed from the node's radio settings (EU narrow until the node reports them), and refuses a message whole when the bot would exceed dutyCyclePercent of the rolling window. Default on, 9% of one hour (324 s): EU868 allows 10% for all node traffic, 1% stays free for repeats, adverts and ACKs. Charges persist across gateway restarts. nodeCeilingPercent (default 10) also refuses when the node's own measured TX share of the last hour (radio stats txAirSecs, polled once a minute, all its traffic) would pass it. floodWeight (default 2) multiplies the charge of a DM that goes out as a flood because no direct path is known, since repeaters air it again. dutyCyclePercent and nodeCeilingPercent accept up to 100 and floodWeight goes down to 1 to loosen the limits (other regions, licensed operation): that is a security change, and the band rules are the operator's responsibility.",
  },
  sessionSendRateLimit: {
    label: "Per-Session Send Rate Limit",
    help: "Low-level flood guard per producing session (default 10 radio packets and 1270 trimmed UTF-8 text bytes per 10 minutes). Throws a typed retry error after target identity resolution, before any radio frame; no global hooks or queue. Named accounts inherit the root and partial overrides deep-merge. 2026.10.5 adapter sends without a producing key are account-only; plugin auto-replies still use their route key. enabled:false affects only this layer.",
  },
  sendRetry: {
    label: "DM Delivery Retry",
    help: "Auto-retry DMs that the mesh never confirms (default off). Waits for the node's delivery report, then retransmits up to maxAttempts-1 times with backoffMs between attempts. Every attempt consumes Send Rate Limit budget.",
  },
  durability: {
    label: "Inbound Durability",
    help: "At-least-once inbound delivery across gateway restarts (default on, no setup). Admitted frames are logged locally before dispatch and replayed after a restart — updates and crashes no longer eat messages; a restart mid-turn can duplicate a reply. Pending bodies are blanked at terminal states. Disable only if you cannot accept a pending-body copy at rest (delete the .sqlite + sidecars when opting out).",
  },
  logInboundMessageContent: {
    label: "Log Inbound Message Content",
    help: "When true, Gateway logs include up to 80 characters of inbound mesh text. Default is false (metadata only: sender, target, message id, length).",
  },
  linkWatchdogSeconds: {
    label: "Link Watchdog (seconds)",
    help: "Rebuilds the connection when the node sends no data for this many seconds although the socket is still open. Default 300, minimum 60, 0 turns it off. Uses the local 5 s poll between gateway and node; nothing is sent on air.",
  },
  outboundSignedPlain: {
    label: "Outbound SignedPlain (deprecated)",
    help: "Deprecated and ignored. MeshCore companion firmware rejects SignedPlain (txtType 2) sends, so DMs always go out as Plain. Setting it to true only logs a warning. Remove it from your config.",
  },
  advertLat: {
    label: "Advertised Latitude",
    help: "Override the node's advertised latitude in decimal degrees (-90..90). Both Advertised Latitude and Advertised Longitude must be set to apply; difference must exceed 1e-5° from the node's current position.",
  },
  advertLon: {
    label: "Advertised Longitude",
    help: "Override the node's advertised longitude in decimal degrees (-180..180). Both Advertised Latitude and Advertised Longitude must be set to apply; difference must exceed 1e-5° from the node's current position.",
  },
  inboundTurnBudget: {
    label: "MeshCore Inbound Turn Budget",
    help: "Caps admitted agent turns. Default on and derived from the airtime budget: perSender = sessionSendRateLimit.maxSends, perAccount = the effective sendRateLimit.maxSends, each over its own window (10 per sender and 34 per account per 10 minutes on EU narrow by default). perSender, perAccount and windowMs can only make it tighter. Over budget, a message is dropped with one log line per sender and window: no agent turn, no reply, no airtime. Replays after a restart are not charged.",
  },
  reportFooter: {
    label: "MeshCore Report Footer",
    help: 'Default true. Station reports, the dashboard widget and station maps end with one small line, "Generated with openclaw-meshcore v<version> for OpenClaw by fintlp", linking the GitHub repository. Set false to leave it out. The line holds no data about your mesh.',
  },
  groupMonitorMode: {
    label: "MeshCore Group Monitor Mode",
    help: '"digest" (default) writes admitted channel messages to state/meshcore-group-log.jsonl without waking an agent session. "session" routes each one to an agent session. Only applies when groupPolicy admits channel traffic (default "disabled").',
  },
  groupLog: {
    label: "MeshCore Group Log Limits",
    help: "Digest log limits. retentionHours (default 72) drops older entries; maxBytes (default 5242880, 5 MiB) drops the oldest entries when the file grows past it. The log keeps full message text on disk, readable by the gateway user only. reactions (default false) also records emoji reactions on monitored channels (who reacted, with what, to which message), at most 120 per hour; they never reach an agent session, an alert or the radio.",
  },
  groupAlerts: {
    label: "MeshCore Keyword Alerts",
    help: "Default off. When enabled, a group text that was written to the group log and contains one of keywords (case-insensitive, whole words where the script has word boundaries, message text only) is also appended to state/meshcore-group-alerts.jsonl. An OpenClaw automation can follow that file and forward hits to the owner's chat; the plugin itself sends nothing and starts no agent turn. channels limits it to some channel indices. maxPerHour (default 6) caps alerts per rolling hour; held-back matches are counted on the next alert. Needs digest mode and a groupPolicy that admits channel traffic.",
  },
  radioAlerts: {
    label: "MeshCore Radio Warnings",
    help: "Default off. When enabled, the plugin warns when the noise floor rises (noiseRiseDb, default 6, or noiseLimitDbm, default -95), reception drops (receptionDropPercent, default 50), a node in watchNodes is not heard for quietHours (default 72; a repeater advertises to the whole mesh about every 47 hours), or a battery is low. batteryLowMv (default 3500) covers the own node, and watched nodes with askBattery. Each entry in watchNodes can set its own quietHours and batteryLowMv (0 = no such warning for that node), and askBattery (default false): the plugin then asks that node for its battery voltage once a day. That is one small request on air, counted in the airtime budget; the remote node must allow it. Nodes that are not listed never cause a warning. Each warning is one line in state/meshcore-radio-alerts.jsonl, which an OpenClaw automation can forward to the owner's chat; the plugin sends no message itself and starts no agent turn. Noise and reception need stationHistoryDays of 14 or more. reminderDays (default 7, 0=never) repeats an open warning.",
  },
  advertOnConnect: {
    label: "Advert on Connect",
    help: "Send one self-advert immediately after the node connects (default: false). Respect shared airtime — see docs/USAGE.md.",
  },
  advertIntervalHours: {
    label: "Advert Interval (hours)",
    help: "Hours between scheduled self-adverts while connected. 0 disables scheduled adverts (default). Values greater than 0 are clamped to a minimum of 1 hour.",
  },
  advertScope: {
    label: "Advert Scope",
    help: '"zero-hop" (default) advertises only to nodes in direct radio range. "flood" advertises mesh-wide and consumes shared airtime on every relay — use sparingly.',
  },
  commandRepliesEnabled: {
    label: "Command Replies",
    help: "Feature toggle for native replies. Stock prefix-addressed peers are denied by default; only an explicitly full-key-allowlisted !ping compatibility exception remains.",
  },
  publicStats: {
    label: "Public Station Stats",
    help: 'Opt-in (default off). A DM that says exactly "!stats" gets one short line from the plugin, without an agent turn: stations that advertised in 24 h, node uptime, own TX airtime, battery. No names, keys or positions. Answers unpaired senders too (not when dmPolicy drops them); one reply per sender per 10 min, 3 per account per 10 min, normal send and airtime limits apply.',
  },
  commandPingAllowFrom: {
    label: "Native Ping Full-Key Allowlist",
    help: "Optional compatibility exception. Canonical !+64-hex entries only; a uniquely mapped, normally admitted sender may receive a separately budgeted !ping reply. Other native commands stay denied.",
  },
  contactBookMaxEntries: {
    label: "Contact Book Max Entries",
    help: "Maximum number of entries persisted in the advert contact book (default 500, 0=unbounded). When full, the oldest advert-sourced entry is evicted; entries from the node's contact list are not evicted by this cap.",
  },
  contactBookExpiryDays: {
    label: "Contact Book Expiry (days)",
    help: "Contacts not heard for this many days are removed from the contact book (default 30, 0=never, max 3650). Contacts still in the node's own contact list are kept. Pairing approvals, allowlists and the contact's identity-binding history are kept, and a removed contact comes back with its next advert.",
  },
  stationHistoryDays: {
    label: "Station History (days)",
    help: "Saves one line of numbers per hour, so you can ask how the mesh changed over time: stations heard, noise floor, channel load, received and damaged packets. Kept for this many days (default 0 = off, max 365) in ~/.openclaw/state/meshcore-station-history.jsonl, mode 0600. No names, ids, keys, positions or message text, and nothing is sent on air.",
  },
} satisfies Record<string, ChannelConfigUiHint>;
