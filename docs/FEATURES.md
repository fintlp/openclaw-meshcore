# Features

Everything this plugin can do, on one page: what it is, whether it is on, how to switch it, where to read more, and which tests cover it. This is an index. How a feature works is explained only behind the links.

- **Default:** what you get without any configuration. Settings are under `channels.meshcore`. The full list is in the [config reference](../README.md#config-reference), and what each setting risks is in the [operate skill](../bundled-skills/meshcore-operate/SKILL.md#settings-at-a-glance).
- **Tests:** `send` stands for `src/send.test.ts`. Names after "on air" are cases of the [radio tests](../radio-tests/RUNBOOK.md), which run on real nodes.
- **(next)** is on `main` but not in a release yet. The [changelog](../CHANGELOG.md) says since when a feature exists.

## The feature tree

- [Connection and setup](#connection-and-setup): TCP, setup wizard, one-line setup, environment variables, several nodes, probe
- [Direct messages](#direct-messages): chat, long replies, pacing, retry, emoji reactions, prompt hints
- [Channels](#channels): listening, group log, session mode, rules per channel, open channel warning
- [Who gets in](#who-gets-in): pairing, unique identity, replay protection, access tiers, security audit
- [Airtime and flood protection](#airtime-and-flood-protection): airtime budget, flood weighting, send limits, pairing limit, turn budget
- [Reliability](#reliability): messages survive a restart, link watchdog, crash protection
- [Your node on the mesh](#your-node-on-the-mesh): adverts, position, public statistics, ping
- [Monitoring and reports](#monitoring-and-reports): contact book, node status, dashboard, report, map, history, radio warnings, battery of remote nodes, summaries, alerts
- [Commands and skills](#commands-and-skills)
- [Built, but locked](#built-but-locked)
- [Not possible, on purpose](#not-possible-on-purpose)

## Connection and setup

| Feature | Default | Setting or command | More | Tests |
| --- | --- | --- | --- | --- |
| Connect over TCP to a node with companion firmware | on, port 5000 | `transport`, `host`, `port` | [Node setup](NODE-SETUP.md) | `transport`, `device-client` |
| Setup wizard that checks the node before it saves anything | - | `openclaw onboard` | [Quickstart](QUICKSTART.md) | `setup-detect`, `setup-core`, `setup-group-write` |
| Says why a node refuses the connection | on | - | [Changelog](../CHANGELOG.md) | `device-client.refused` |
| Setup in one line | - | `openclaw channels add meshcore` | [Install](../README.md#install) | `setup-contract` |
| Node from environment variables | - | `MESHCORE_HOST`, `MESHCORE_PORT` | [Install](../README.md#install) | `setup-contract` |
| Switch the channel off, for example to use the MeshCore app on the node | on | `enabled` | [One client rule](NODE-SETUP.md#the-one-companion-client-rule) | `config-schema` |
| Several nodes on one gateway, each with its own settings | one node | `accounts`, `defaultAccount`, `name` | [Config reference](../README.md#config-reference) | `accounts`, `account-default-inheritance`, `session-config-inheritance` |
| Check the connection without disturbing it | - | `openclaw channels status --probe` | [Verification](../README.md#verification-procedure) | `probe` |

## Direct messages

| Feature | Default | Setting or command | More | Tests |
| --- | --- | --- | --- | --- |
| Two-way chat with your agent | on, after pairing | `dmPolicy` | [Pairing](USAGE.md#the-pairing-lifecycle-operators-view) | `inbound.behavior`, `send`, on air: `dm` |
| Send a message from the command line or from an agent | - | `openclaw message send`, `defaultTo` | [Addressing](../README.md#addressing--the-contact-book) | `normalize`, `channel.outbound`, on air: `cli-full-key-dm` |
| Long replies split by bytes, never inside a character or an emoji | on, 127 bytes | `textChunkLimit` | [Config reference](../README.md#config-reference) | `chunk-unicode`, on air: `chunking` |
| Numbered parts, `[1/3]` | on | `chunkNumbering` | [Config reference](../README.md#config-reference) | `send`, on air: `chunking` |
| Wait between the parts of a long reply, so that none gets lost | on | `sendPacing` | [`sendPacing`](../README.md#sendpacing) | `send`, `airtime` |
| Send again when the other node does not confirm | off | `sendRetry` | [`sendRetry`](../README.md#sendretry) | `send-retry` |
| Emoji reactions reach the agent as a note, never as a turn | on | - | [Reactions](USAGE.md#reactions) | `reaction`, `inbound.reaction`, on air: `reaction-in` |
| Parts of a reply while it is written | OpenClaw's default | `streaming` | [Config reference](../README.md#config-reference) | `block-streaming` |
| Short hints for the agent: plain text, packet size, no relaying | on | - | [Prompt hints](AGENT-SCOPING.md#prompt-hints-from-the-plugin) | `agent-prompt` |
| Hidden characters are removed from texts and names | on | - | [Hidden characters](../SECURITY.md#hidden-characters-in-inbound-text-since-20261210) | `mesh-text` |

## Channels

Channels are receive-only. The code refuses to send there, with every setting.

| Feature | Default | Setting or command | More | Tests |
| --- | --- | --- | --- | --- |
| Listen to channels, with a list of channels | off | `groupPolicy`, `groups`, `channels`, `groupAllowFrom` | [Group monitoring](USAGE.md#group-monitoring-digest-mode) | `inbound.behavior`, `group-root-inheritance` |
| Write what is heard to a log, without waking the agent | on when listening | `groupMonitorMode: "digest"`, `groupLog` | [Group log](GROUP-LOG.md) | `group-log`, `monitor`, `digest-isolation` |
| Log emoji reactions, too | off | `groupLog.reactions` | [Reactions](GROUP-LOG.md#emoji-reactions) | `digest-isolation` |
| Start an agent turn for a channel message, which can never answer there | off | `groupMonitorMode: "session"`, `mentionPatterns` | [Group monitoring](USAGE.md#group-monitoring-digest-mode) | `monitor` |
| Rules per channel: tools, mention, prompt | none | `groups` | [Group config](../README.md#group-config-groupschannel0) | `inbound.behavior`, `group-root-inheritance` |
| Warn when an admitted channel can be read by anyone | on | - | [Open channels](../README.md#open-channels) | `channel-class`, `open-channel-status` |

## Who gets in

| Feature | Default | Setting or command | More | Tests |
| --- | --- | --- | --- | --- |
| New contacts need your approval | on | `dmPolicy: "pairing"`, `allowFrom`, `openclaw pairing approve` | [Pairing](USAGE.md#the-pairing-lifecycle-operators-view) | `inbound.behavior`, `pairing-reply` |
| A sender must match exactly one full key | on, no switch | - | [DM identity](../SECURITY.md#dm-identity-and-approval-enforcement) | `dm-identity`, `inbound-decisions`, `identity-binding` |
| Drop recorded DMs that are sent again, for 30 days | on | - | [Replay](../SECURITY.md#replay-revalidation-and-upgrade-dead-letters) | `recent-dm`, `inbound-durability.replay`, on air: `replay-fresh`, `replay-24h` |
| Two access tiers: guests without tools, and your own nodes | not set up | recipe | [Access tiers](../bundled-skills/meshcore-operate/access-tiers.md) | `access-tiers` |
| `openclaw security audit` reports risky tools behind the mesh | on | - | [Audit](AGENT-SCOPING.md#the-audit-checks-this-for-you) | `tool-exposure` |

## Airtime and flood protection

A message over a limit is refused as a whole, before anything goes on air. Details for all rows: [the flood guard](../README.md#the-flood-guard-the-agent-cannot-shout-in-dms-either).

| Feature | Default | Setting or command | Tests |
| --- | --- | --- | --- |
| Limit for the bot's own time on air, kept over restarts | 9% of an hour | `airtimeBudget` | `airtime-budget`, on air: `airtime-ledger` |
| Limit for everything the node transmits | 10% of an hour | `airtimeBudget.nodeCeilingPercent` | `airtime-guards` |
| A message without a known path counts double, because repeaters send it again | on | `airtimeBudget.floodWeight` | `send` |
| Packet limit per node connection | 34 in 10 minutes on EU narrow | `sendRateLimit` | `rate-limit` |
| Packet limit per agent session | 10 in 10 minutes | `sessionSendRateLimit` | `session-rate-limit` |
| Limit for pairing replies | 3 new contacts in 10 minutes | - | `pairing-budget` |
| Limit for agent turns that the mesh can start | follows the send limits | `inboundTurnBudget` | `turn-budget`, on air: `turn-budget` |

## Reliability

| Feature | Default | Setting or command | More | Tests |
| --- | --- | --- | --- | --- |
| Messages survive a restart, and repeats are answered once | on | `durability` | [`durability`](../README.md#durability) | `durability`, `monitor-durability-repro` |
| Reconnect when the node goes silent | on, 300 s | `linkWatchdogSeconds` | [Config reference](../README.md#config-reference) | `link-watchdog`, `monitor` |
| Faults on the link stay away from the gateway | on | - | [Security design](../SECURITY.md#security-design) | `gateway.crash-guard`, `node-status.best-effort` |

## Your node on the mesh

| Feature | Default | Setting or command | More | Tests |
| --- | --- | --- | --- | --- |
| Send an advert after the connect or every few hours | off | `advertOnConnect`, `advertIntervalHours`, `advertScope` | [Self-adverts](USAGE.md#activescheduled-self-adverts) | `advert-scheduler` |
| Set the position that the node advertises | off | `advertLat`, `advertLon` | [Position](USAGE.md#position-admin) | `config-schema`, `device-client` |
| Answer `!stats` from other mesh users with one line of numbers | off | `publicStats` | [`!stats`](../README.md#opt-in-public-station-stats-stats) | `public-stats` |
| Answer `!ping` from listed keys | off, the list is empty | `commandPingAllowFrom`, `commandRepliesEnabled` | [`!ping`](../README.md#sole-compatibility-exception-explicit-full-key-ping) | `inbound.behavior`, on air: `ping` |

## Monitoring and reports

All of it reads what the node already knows, and nothing goes on air. The one exception is the battery question to your own remote nodes. Alerts go to your own chats, never to the mesh.

| Feature | Default | Setting or command | More | Tests |
| --- | --- | --- | --- | --- |
| Contact book: stations heard, type, hops, position | on, 30 days, 500 entries | `contactBookExpiryDays`, `contactBookMaxEntries` | [Contact book](../README.md#addressing--the-contact-book) | `contact-book`, `contact-sync`, on air: `heard-stamps` |
| List of stations without full keys, for agents | on | - | [Discovery](USAGE.md#discovery-surface) | `discovery-summary` |
| Status of the own node: battery, noise, counters, radio settings, GPS | on | - | [What the agent sees](USAGE.md#what-the-agent-can-see-and-do) | `node-status`, `airtime-guards`, `own-gps` |
| Live dashboard in the Control UI and the apps | on request | `meshcore.dashboard.snapshot` | [Dashboard](DASHBOARDS.md#live-dashboard) | `dashboard`, on air: `dashboard-feed` |
| Station report as a picture or PDF | on request | `meshcore.dashboard.report` | [Report](DASHBOARDS.md#station-report) | `dashboard` |
| Station map, drawn offline | on request | ask the agent | [Map](DASHBOARDS.md#station-map) | `station-map` |
| Station history: one line of numbers per hour | off | `stationHistoryDays` | [History](DASHBOARDS.md#station-history) | `station-history` |
| Warn when noise or reception gets worse, a node of yours goes silent, or a battery is low | off | `radioAlerts`, noise and reception also need `stationHistoryDays` | [Radio warnings](RADIO-WARNINGS.md) | `radio-alerts`, `radio-alerts-source` |
| Ask your own remote nodes for their battery once a day. Uses airtime | off, a switch per node | `askBattery` and `batteryLowMv` in `radioAlerts.watchNodes` | [Battery of a remote node](RADIO-WARNINGS.md#battery-of-a-remote-node) | `remote-battery` |
| Summary of the channels, every hour or every evening | off | group log and an automation with `meshcore.channel.summary` (next) | [Recipe](../bundled-skills/meshcore-operate/monitor-recipe.md) | `group-log`, `channel-summary` |
| Alert when a word is written on a channel | off | `groupAlerts` | [Keyword alerts](GROUP-LOG.md#keyword-alerts-groupalerts-off-by-default) | `group-alerts` |
| Message text in the gateway log | off | `logInboundMessageContent` | [Config reference](../README.md#config-reference) | `config-schema` |
| Credit line under reports and maps | on | `reportFooter` | [Footer](DASHBOARDS.md#look-and-footer) | `dashboard`, `station-map` |

## Commands and skills

The command works only for the owner, and never over the mesh.

| Feature | What it does | More | Tests |
| --- | --- | --- | --- |
| `/meshcore_log_clear` | shows or deletes the stored channel messages | [Clearing the log](GROUP-LOG.md#clearing-the-log) | `log-commands` |
| Skill `meshcore-operate`, part of the plugin | the agent helps the owner with status, settings, reports and faults | [Skill](../bundled-skills/meshcore-operate/SKILL.md) | `skills` |
| Skill `meshcore-connect`, separate on ClawHub | first installation by chat | [Skill](../skills/meshcore-connect/SKILL.md) | `skills` |

The other settings are standard OpenClaw settings that the host handles: `contextVisibility`, `dmHistoryLimit`, `dms`, `historyLimit`, `markdown`, `mediaMaxMb`, `responsePrefix`. Three older forms still work or are accepted: `blockStreaming`, `blockStreamingCoalesce`, `chunkMode`. `outboundSignedPlain` is ignored.

## Built, but locked

This code exists and is tested, but nobody can use it in this version.

| Feature | Why it is locked | Tests |
| --- | --- | --- |
| Mesh commands `!status`, `!neighbours`, `!rstatus` and `!trace` | [DM commands](../README.md#dm-commands) are refused for everybody, because a mesh sender is not proven well enough | `repeater-ops`, `inbound.behavior` |
| Proof of identity by a signed answer | nothing in the plugin asks for it yet | `signature-verify` |

## Not possible, on purpose

- Send to a channel.
- Run OpenClaw commands from a direct message.
- Change the frequency or other radio settings of the node. The plugin only reads them.
- Manage repeaters over the mesh.
- Connect over Bluetooth or USB. Only TCP is built.
- Send emoji reactions, pictures or files.

## Keeping this page right

A change that adds, removes or switches a feature changes its row here in the same pull request. `src/features-doc.test.ts` fails when a setting or an owner command is missing here, or when a named test, radio case or linked file does not exist. It does not check that the words are true.
