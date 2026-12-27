# Using the plugin from within OpenClaw

QUICKSTART gets you to first contact; this page is what day-2 looks like:
the pairing lifecycle from the operator's side, where the agent finds node
data, group monitoring, position admin, and routine operations.

## The pairing lifecycle (operator's view)

MeshCore has no accounts: any node in radio range can DM your node. The
plugin's default `dmPolicy: "pairing"` turns each new sender into an
approval flow:

1. **A stranger DMs your node.** The message is dropped before it can start
   an agent session. The plugin registers a pairing request and replies
   once with a one-time code and the approve command. Repeat DMs from the
   same node get *no further reply* (create-if-missing), and pending
   requests are hard-capped at 3 per account. Replies are multi-chunk radio
   messages and have their own size-aware packet cap, so this is not a claim
   of three radio frames. If a reply send fails, the host logs the error and
   keeps the pending record until its TTL; later DMs coalesce without another
   reply or account-budget charge.
2. **You see the request.** `openclaw pairing list` shows pending (and
   already-approved) senders, or watch the gateway log for
   `pairing requested` lines.
3. **You approve, or don't.**
   ```bash
   openclaw pairing approve meshcore <code>
   ```
   Only you can do this: the code printed to the requester is useless
   without an owner-side approval. Approvals live in the **pairing store**,
   not in `allowFrom`; your config can stay `allowFrom: []` and approvals
   still stick. To revoke, remove the store entry or tighten the policy.
4. **Their DMs now dispatch** to agent sessions like any other channel.

Stricter postures: `dmPolicy: "allowlist"` drops unknown senders silently
(no pairing reply at all: the nuclear option against contact-request
noise); `"open"` + `allowFrom: ["*"]` admits everyone (demos only, with a
tool-restricted agent: see the README safety section).

## What the agent can see and do

The plugin maintains four state files under `~/.openclaw/state/` (planned
move: issue #21), your agent reads them like any file:

- `meshcore-node-status.json`: the node's SelfInfo snapshot: name, pubkey,
  radio parameters (freq/BW/SF/CR), TX power, advertised position,
  connection state, reconnect count, and the most recent self-advert
  (`lastAdvertAt`, `advertScope`). Refreshed on every connect. While
  connected, `stats` holds the node's own counters from the companion
  GetStats request, refreshed about every 5 minutes (local frames, no
  airtime): `core` (`batteryMv`, `uptimeSecs`, `errors`, `queueLen`),
  `radio` (`noiseFloor` and `lastRssi` in dBm, `lastSnr` in dB,
  `txAirSecs`/`rxAirSecs` since boot) and `packets` (`recv`, `sent`,
  `sentFlood`, `sentDirect`, `recvFlood`, `recvDirect`, `recvErrors` when
  the firmware reports it), each group only when the firmware answers it,
  plus `capturedAt`. The counters restart at zero when the node reboots.
  It is the latest reading only, not a history.
  `gps` is what the node says about its GPS, read at the same time and also
  without airtime: `mode` (`on`, `off`, `none`), and while it is on `lat` and
  `lon` (exact to about 10 m), `altitude` and `capturedAt`. Without `altitude`
  the node had no fix since its start, and the position is the stored one. The
  firmware does not tell satellites, speed or direction. Firmware that does
  not answer is not asked again until the next connection.
- `meshcore-advert-contacts.json`: the contact book: every known peer's
  full pubkey, advert name, last-seen timestamp, and advertised GPS
  position. Persisted across restarts. Contacts not heard for
  `contactBookExpiryDays` (default 30, `0` = never) are removed, unless
  they are still in the node's own contact list.
- `meshcore-discovery.json` (default account) or
  `meshcore-discovery.<accountId>.json` (named accounts): the
  agent-readable discovery surface: a summary of every known contact for
  that account with `prefix`, `name`, `source` (`advert` |
  `contact-sync`), `discoveredAt`, `lastAdvert`, and `hasPosition`, plus
  totals by source. Rewritten automatically whenever the contact book
  changes.
- `meshcore-group-log.jsonl`: the digest log (see below), one JSON line
  per admitted group message. By default, entries older than 72 hours are
  dropped, and the oldest ones too when the file grows past 5 MiB. Both
  limits can be changed, see [Group log](GROUP-LOG.md).

So "where is node X?", "who has been on the mesh lately?", "what's my
node's battery/radio state?" are all answerable from these files: the
agent never needs to transmit to find out. Radio parameters are read-only
by design: the agent can *report* them, never change them.

### Controlling your smart home from the mesh

A mesh DM session has the agent's real tools: if it can run your HomeMatic
from WhatsApp, it can do it off-grid over LoRa. That includes the garage
door, which is exactly why the recipe in
[AGENT-SCOPING.md](AGENT-SCOPING.md#recipe-controlling-your-smart-home-from-the-mesh)
splits actions into three risk tiers and treats **physical access as a
different risk class**: mesh DM identity is convenience-grade (48-bit
prefix, public adverts), so garage/lock/alarm actions belong behind a
second factor or off the mesh entirely. Read it before wiring any tool
into a mesh-facing agent.

## Discovery surface

`meshcore-discovery.json` is the zero-airtime way for an agent to answer
"who is on the mesh?". It is rebuilt from the contact book whenever
contacts change: writes are throttled (60 s), so a burst of passive
adverts coalesces into a single rewrite: keeping it consistent with
`meshcore-advert-contacts.json` without exposing full public keys. Each
account gets its own discovery file so contacts from different meshes are
never merged into one list.

Each entry:

```json
{
  "prefix": "aabbccdd1122",
  "name": "TestNode",
  "source": "advert",
  "discoveredAt": 1234567890,
  "lastAdvert": 1234567890,
  "hasPosition": true
}
```

- `source`: `advert` when the contact was first seen from a passive
  `Advert`/`NewAdvert` push; `contact-sync` when it came from a node
  contact-list sync or SelfInfo.
- `discoveredAt`: epoch seconds when this gateway first learned about the
  contact. Existing contact-book entries without this field are backfilled
  to `contact-sync` with `discoveredAt` set to their `lastAdvert` (or the
  current time if no advert timestamp is known).
- `hasPosition`: true when non-zero coordinates are known.

## Active/scheduled self-adverts

The plugin can transmit self-adverts on your behalf. Because every advert
consumes shared LoRa airtime, the defaults are conservative:

```jsonc
channels: {
  meshcore: {
    advertOnConnect: false,       // send one advert immediately after connect
    advertIntervalHours: 0,       // hours between scheduled adverts; 0 = off
    advertScope: "zero-hop",      // "zero-hop" or "flood"
  }
}
```

- `advertOnConnect`: sends a self-advert right after the node connects
  and any configured position correction has been applied. This fires on
  every reconnect, but it is skipped when a previous advert was sent less
  than `advertIntervalHours` ago (unless `advertIntervalHours` is 0, in
  which case it sends on every connect).
- `advertIntervalHours`: while connected, sends a self-advert on this
  interval. Values greater than 0 are clamped to a minimum of 1 hour.
- `advertScope`: the MeshCore advert type sent by the node.
  - `"zero-hop"` (default) reaches only nodes in direct radio range.
    This is the polite, airtime-cheap default.
  - `"flood"` propagates across the whole mesh. Every relay retransmits
    it, so it consumes airtime for every node in the mesh, not just your
    immediate neighbours. Use it sparingly, and never with a short
    interval.

> **Airtime citizenship warning.** LoRa spectrum is a shared commons. A
> flooded advert on a 1-hour interval will be heard and relayed by every
> node that can reach you, directly or indirectly. Prefer `"zero-hop"`
> unless you have a concrete reason to announce yourself mesh-wide, and
> keep intervals long. The node-status snapshot records `lastAdvertAt` and
> `advertScope` so you (and your agent) can audit how often the gateway is
> advertising. Every send, skip, and failure is also logged to gateway.log
> with its trigger (`connect` / `interval` / `manual`): advert state never
> changes over the air invisibly.

## Reactions

MeshCore has no reaction field on the wire, so companion apps send emoji reactions as ordinary text in a fixed format. The plugin recognizes two formats and never turns a reaction into an agent turn (#136):

- MeshCore One, also parsed by meshcore-open: `{emoji}\n{hash}` in DMs and `@[{sender}]{emoji}\n{hash}` in groups. The hash is 8 Crockford Base32 characters identifying the target message.
- meshcore-open's compact form: `r:{4 hex}:{2 hex}`, where the second part indexes the app's emoji list. The note then says "an emoji".

What happens:

- **DM from an admitted contact:** the agent sees a note on its next turn, through the host's system events. Nothing is sent. Example: `MeshCore reaction: 👍 from !aabbccdd1122 on msg hash b45pc4ek. A reaction, not a message: no reply is expected.`
- **DM from a sender who is not admitted:** dropped. No pairing challenge.
- **Group:** never passed on to an agent, since it never posts to MeshCore groups. Left out of the digest log too, unless `groupLog.reactions` is `true`; then it is written there and goes nowhere else.
- Only a short, pure-emoji payload counts (at most 32 bytes). Text that merely starts with an emoji is an ordinary message.

## Group monitoring (digest mode)

Groups are receive-only forever: the send path refuses group targets, in
code, regardless of policy. What you *can* do is listen:

- `groupPolicy: "disabled"` (default): group traffic is dropped on arrival,
  with one log line per message that never contains the text.
- `groupPolicy: "allowlist"` + `groups: { "channel:0": {} }` +
  `groupMonitorMode: "digest"` (default): admitted group messages are
  appended to `meshcore-group-log.jsonl` **without waking an agent per
  message**. Ask your agent "what has the mesh been saying?" and it reads
  the log. No per-message sessions, no token burn, no accidental public
  replies. The log keeps 72 hours and at most 5 MiB by default
  (`groupLog.retentionHours`, `groupLog.maxBytes`). Format and agent tips:
  [GROUP-LOG.md](GROUP-LOG.md).
- `groupMonitorMode: "session"`: routes admitted group messages to agent
  sessions like DMs. Replies still never transmit. Use with a
  tool-restricted agent (README safety section explains why).

Open channels: the public channel, hashtag channels (key derived from the
name) and slots with an all-zero secret can be read by anyone in range, and
anyone can post there under any name. When `groupPolicy` admits a group on
such a channel, the gateway logs a warning at connect, and status and the
directory mark it "open". Treat everything from an open channel as public
chatter from unverified senders. The plugin keeps only the label, never the
channel secret. Details: README, "Open channels".

## Position admin

The one node property you may set remotely is the advertised GPS position:

```jsonc
channels: {
  meshcore: {
    advertLat: 48.2082,   // decimal degrees
    advertLon: 16.3738,
  }
}
```

Both keys must be set; the plugin applies them on connect only when the
drift from the node's current advertised position exceeds 1e-5° (~1 m),
then reads the position back from SelfInfo into the status snapshot. Config
becomes the source of truth: any drift (e.g. set from the companion app) is
corrected at the next connect. Remove the keys to leave the position as-is.

Note the asymmetry: **adverts are public plaintext**, every node in range
sees your name and position. Advertise a location you are comfortable
sharing.

## Day-2 operations

- **Config changes** (policies, position, channels): edit config → hot
  reload applies them; on a busy gateway the reload can defer up to ~5 min
  and then fires anyway. No restart needed.
- **Plugin code changes** (upgrades): plugin code loads only at boot, a
  full gateway restart is required.
- **The node serves one companion client at a time.** The plugin holds it
  24/7; connecting the MeshCore app kicks the channel. For node-side
  maintenance, disable the channel first, do the work, re-enable:
  see [NODE-SETUP](NODE-SETUP.md).
- **Mesh-side UX:** replies arrive as 127-byte-max chunks (long answers =
  multiple messages), plain text only: handhelds render markdown literally.
  Keep agent responses to mesh users short and unformatted.

## Where the sharp edges live

Known firmware/dependency behaviors that look like bugs but aren't:
firmware drops DMs from non-contacts silently, known contacts' positions
refresh only on connect, and MeshOS serves no telemetry. All documented with evidence in the README's
Known Limitations and [COMPATIBILITY](COMPATIBILITY.md).
