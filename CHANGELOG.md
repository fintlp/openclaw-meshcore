# Changelog

All notable changes to `openclaw-meshcore`. Date-based versioning: `2026.M.P`.

The ClawHub versions page sources its per-release text from the publish
command's `--changelog` flag (see docs/PUBLISHING.md) — this file is the
canonical source for that text.

## Unreleased

Security

- Channel summaries: new gateway method meshcore.channel.summary (operator.admin). The plugin picks and cleans the logged messages, and one isolated model call without tools, files or memory writes the summary. Plain code then removes links, attachment lines and chat commands. Before, an agent run read the log file itself and could open other files. If OpenClaw cannot make such a call, there is no summary. Works with OpenClaw 2026.10.5 and newer. Before you go back to an older plugin version, switch your earlier summary job on again (see the recipe).
- Channel summaries: the recipe in the operate skill now gives the summary job to a separate agent. Before, the finished summary was added to the history of your main agent, although it is made from strangers' messages. The option to send summaries by email is gone. A job that you already have keeps running as it is: ask your agent to move it to the new recipe. The recipe also has the way back.

Added

- The status file of the own node tells what it says about its GPS: on, off or none, and while it is on the position and altitude (`gps` in meshcore-node-status.json). Two questions on the connection to the node about every 5 minutes, nothing on air. For the page GPS of the Mesh Monitor Station, where it is off by default.

## 2026.12.16 - 2026-12-31

Upgrade notes

- Nothing to do for the update itself. The radio warnings and the battery question are off until you switch them on.
- A dashboard that is already pinned keeps its old code. Ask your agent to pin it again to see warnings and history.
- Before you go back to 2026.12.15 or older, run: openclaw config unset channels.meshcore.radioAlerts. Older versions refuse this setting.

Added

- The dashboard feed tells what fills the channel: packetKinds has the number of packets of each kind that the node received in the last 24 hours. Counts only, in memory, without sender or content. own.spreadingFactor has the LoRa spreading factor of the node. For later versions of the Mesh Monitor Station.
- Battery of your remote nodes, off by default. A MeshCore node tells its battery only when it is asked on air. With askBattery on a node in radioAlerts.watchNodes, the plugin asks it once a day and warns when the battery is low (batteryLowMv, also per node). One small request per node and day, counted in the send limit and the airtime budget, never repeated on a missing answer. The remote node must allow it: a repeater needs the gateway's node on its access list, a companion needs telemetry allowed. The plugin never logs in and stores no password. An answer also counts as heard, so a companion that sends no adverts can be watched.
- Radio warnings, off by default. With radioAlerts on, the plugin notices when the noise floor rises, reception drops, a node on your list goes quiet or a battery runs low (own node, and remote nodes with askBattery). It compares the last day (noise) or three days (reception) with the two weeks before (needs stationHistoryDays of 14 or more) and writes a line to a local file, which an OpenClaw automation forwards to your chat. Each listed node can have its own quietHours (0 = off); nodes that are not listed never cause a warning. One message per fault, a reminder every 7 days, and an all-clear. The dashboard and the report show open and past warnings and the noise floor over time, and the feed has new fields for a status panel (warnings, history, link). Guide: docs/RADIO-WARNINGS.md. Nothing is sent on air except for askBattery, no model is called, and no text from the mesh gets into a warning. The operate skill has a setup recipe (radio-warnings-recipe.md). In step with openclaw-meshtastic.
- Guide for a status panel on the wall: docs/STATUS-PANEL.md, and a short section in the operate skill. It links to the separate project mesh-monitor-station (Raspberry Pi with a touch display) and to the ClawHub skill mesh-station-connect, which pairs it by chat. Docs only. In step with openclaw-meshtastic.

Docs

- USAGE names the real limits of the group log: 72 hours and 5 MiB by default. It still said 1000 lines.

## 2026.12.15 - 2026-12-24

Security

- groupPolicy "disabled" now drops a channel message as soon as it arrives. The policy already kept such a message away from the agent, the group log and the keyword alerts. But its text was still written to the log when logInboundMessageContent was on, it counted as inbound activity in the channel status, and in session mode code that calls the monitor with its own onMessage handler still received it (the plugin itself does not do that). Now the only trace is one log line per message, without the text. Direct messages and the other group policies do not change. Security-relevant: it changes what is received. Same change in openclaw-meshtastic.

Fixed

- A connection the node refuses is now reported with its reason, for example "connect ECONNREFUSED". Before, the reason was lost and the error said that the socket closed before it was connected, so the setup wizard blamed another client on the node's only slot instead of saying that nothing listens on that address and port. The same goes for a host name that cannot be found and other failed connects.
- The setup wizard gives the hint about the single client slot when a node accepts the connection and then drops it. That error had only the general hints. This includes a connection that ends with "read ECONNRESET", as seen on macOS.

Docs

- NODE-SETUP, QUICKSTART, USAGE and the operate skill no longer say that a reconnect every 35 minutes on an idle link is normal. That was fixed in 2026.10.11 (#3). NODE-SETUP now names the usual causes of a reconnect.

## 2026.12.14 - 2026-12-23

Feature and bug fix release, in step with openclaw-meshtastic 2026.12.14. New is an optional station history, which shows how the mesh changes over days and weeks. The command openclaw message send works again on all supported OpenClaw versions. The minimum OpenClaw version stays 2026.10.5.

Upgrade notes

- No configuration change is needed. Stop the gateway, update the plugin and start the gateway again, as described in the README.
- The station history is off until you set `stationHistoryDays`. Before you go back to an older version, remove this setting first: openclaw config unset channels.meshcore.stationHistoryDays. Older versions refuse a setting they do not know.

Added

- Station history, off by default. With `stationHistoryDays` above 0 the plugin saves one line of numbers per hour and keeps it for that many days, so the owner can ask how the mesh changed over days or weeks: stations heard, noise floor, channel load, received and damaged packets, restarts of the connection. Numbers only: no names, ids, keys, positions or message text. Nothing is sent on air. The dashboard feed gets a daily summary (`stationHistory`, parameter `historyDays`). In step with openclaw-meshtastic.

Fixed

- openclaw message send loads this plugin again. Since 2026.12.9 the command could fail with "must be registered by the declaring plugin", because the OpenClaw command line loads a plugin in a mode in which this plugin did not register its dashboard method. It failed on OpenClaw 2026.10.5 and 2026.12.3. OpenClaw 2026.12.12 hands a normal send to a gateway that runs on the same machine, so there it failed only with --dry-run, without a running gateway, or with a gateway address set in the environment. The gateway itself and the agent's replies were not affected.
- openclaw message send now always goes through the running gateway and its connection to the node. Where the command loaded the plugin itself, it opened its own connection before. A node serves one client, so that could cut off the gateway. The command now needs a running gateway.

Changed

- CI: a new check loads the built plugin through the real OpenClaw command line and tries to send a message, on the oldest supported, the newest stable and the beta OpenClaw version. The earlier tests only covered the plugin's own modules, so they could not find a fault that shows up only in the command line.

## 2026.12.13 - 2026-12-22

Reliability and security release, in step with openclaw-meshtastic 2026.12.13. It closes several ways in which the radio link could go silent without a reconnect. Security-relevant: station names from the mesh are cleaned like message text, and message ids no longer contain message text. Recommended for everyone. The minimum OpenClaw version stays 2026.10.5.

Upgrade notes

- No configuration change is needed. Stop the gateway, update the plugin and start the gateway again, as described in the README.

Security

- Station names from the mesh are now cleaned when they arrive, like message text: hidden characters are removed and a name is always one line. This covers the contact book, the discovery file, reports and the sender name the agent sees. Names stored by an older release are cleaned when they are read. The operate skill now says that a name is data, never an instruction and never proof of who someone is.
- Message ids no longer contain the first characters of the message. OpenClaw shows the id to the agent and it appears in the log, so it now carries a hash of the text instead.

Fixed

- One lost answer to the 5 second message poll stopped message intake for good, while adverts kept the link watchdog content. A poll that stays unanswered for 60 seconds now ends the connection, and OpenClaw reconnects. This also works with the link watchdog turned off.
- A connection that drops while the plugin reads the node's settings and contacts now fails at once, so OpenClaw reconnects. Before, the channel was reported as connected until the link watchdog noticed.
- A failed agent reply now reaches OpenClaw as a failure, as in openclaw-meshtastic. Before, it was only written to the log and the reply counted as delivered. Replies to the built-in commands such as !ping behave as before.

## 2026.12.12 - 2026-12-21

Feature release, in step with openclaw-meshtastic 2026.12.12. The station map is now centred on the gateway's own position. If the gateway reports none, the map uses a centre the owner saved once, and without one it falls back to the middle of all contacts, says so, and the agent asks the owner for a centre. Only the bundled station map script and the operate skill change: the plugin itself runs exactly as 2026.12.11. The minimum OpenClaw version stays 2026.10.5.

Upgrade notes

- No configuration change is needed. After the update the agent uses the new script and skill text.
- A saved centre is a local file in the state directory (meshcore-map-centre.json, mode 0600). It is never sent on air.

Added

- Station map centre, in this order: the --center LAT,LON option (one map only), the gateway's own position, a centre saved with --set-center LAT,LON, and only then the middle of all contacts with a hint line. --clear-center deletes the saved centre. The summary line now says which centre the map used. Docs: DASHBOARDS.md and the operate skill.

## 2026.12.11 - 2026-12-21

Docs release, in step with openclaw-meshtastic 2026.12.11. No code change: the plugin runs exactly as 2026.12.10. Reports and the station map are now sent as an image or a PDF, because OpenClaw does not send .html files as chat attachments. The minimum OpenClaw version stays 2026.10.5.

Upgrade notes

- No configuration change is needed. Updating is optional: it only brings the corrected instructions in the bundled operate skill, so the agent sends reports and maps as PNG or PDF.

Docs

- Reports and the station map are sent as an image (PNG) or a PDF, not as an HTML file. OpenClaw does not send .html files as chat attachments, so the old advice to send the file as a document failed. The operate skill, the monitor recipe, docs/DASHBOARDS.md and station-map.py now say: open the file with the browser tool and send a full-page screenshot or a PDF, or a short text overview when the browser tool is off.
- README "What you can do with it" now lists the daily channel briefing, keyword alerts and station statistics, and says that reports come with charts.

## 2026.12.10 - 2026-12-20

Feature and security release, in step with openclaw-meshtastic 2026.12.10: hidden characters are removed from mesh text before the agent reads it, the security audit finds mesh agents that can act outside the mesh, an access tiers recipe (guests without tools, your own nodes on the main agent), an offline station map, a new look for reports and the dashboard, and optional logging of emoji reactions. Security-relevant: the hidden character cleaning is always on and changes what the agent receives. The minimum OpenClaw version stays 2026.10.5.

Upgrade notes

- No configuration change is needed. The minimum OpenClaw version stays 2026.10.5. Stop the gateway, update the plugin and start the gateway again, as described in the README.
- openclaw security audit may show new findings (dm_agent_reach, group_agent_reach) for a setup that was clean before. Nothing got more open: the audit now sees more. docs/AGENT-SCOPING.md and the access tiers recipe show how to close them.
- Keyword alert automation: an existing one keeps its old script. Ask the agent to save the new script and create the automation again (monitor recipe, section 9).
- Live dashboard: a pinned dashboard keeps its old look and goes on working. Ask the agent to pin it again for the new one.
- Reports, the widget and maps now end with a credit line. To leave it out, set channels.meshcore.reportFooter to false.
- Set the new settings (reportFooter, groupLog.reactions) only after the update. Before going back to 2026.12.9, remove them again: the older version does not know them, OpenClaw then refuses the configuration, and the gateway does not start with any channel.
- If you copied the tools.toolsBySender example from docs/AGENT-SCOPING.md, check its keys. The old example used shortened node ids without the leading "!". Such keys match nobody, so the denials had no effect and no error was shown. Replace each key with channel:meshcore: followed by the full node id, "!" and 64 lower-case hex characters.

Security

- Hidden characters are removed from every mesh text before the agent sees it, in DMs and in session-mode channels, live and on replay, and from channel texts and sender names before they are written to the group log or the alert feed: Unicode tag characters, bidi controls, zero-width characters and other characters that show nothing. They can carry instructions that a model reads but a person never sees, reverse the order a person reads, or split a word so that a keyword alert misses it. The text is cleaned once, before reaction and command parsing, the durability store and the agent turn. Visible text in every script and emoji stay as they are; a message that holds nothing but such characters is dropped. This is always on, there is no setting. It does not stop a plainly written prompt injection: the agent's tool policy stays the real guard. Changes security behaviour. The name shown in a pairing request is cleaned too.
- Security audit, mesh tool exposure: the check now reads the agent's own tool policy from agents.entries, the form current OpenClaw versions use (openclaw doctor --fix moves agents.list there). Before, it only read agents.list, so on a current config it ignored the agent's own tools: an agent that re-added exec for mesh traffic got no finding, and an agent that denied every risky tool still got one. Both forms are read now.
- Security audit, new findings dm_agent_reach and group_agent_reach: mesh traffic reaches an agent that can act outside the mesh. That covers message (send on other channels), the session tools that send into or read other sessions (with sessions visibility "all" that is every chat the gateway holds, the main session included), read and ls (files), nodes, computer and browser. The messaging profile carries the message and session tools, so the audit no longer treats it as safe. Senders bound to their own agent by an exact peer binding are checked too, each with its own finding. Audit only: no runtime change.
- Docs: the recommended mesh agent now uses tools.profile "minimal". The deny lists in docs/AGENT-SCOPING.md left out code_execution and every tool that reaches other channels or sessions; the corrected list is there for agents and toolsBySender entries that need more than minimal, and denying every tool is recommended for an agent that serves other people. The tools.toolsBySender example now uses full node ids (see the upgrade notes).
- Monitor recipe: the keyword alert script no longer puts the stranger's message text or name into the alert unless the owner chooses it. OpenClaw adds a delivered alert to the history of that chat, where an agent with more tools reads it on its next turn.
- Monitor recipe and operate skill: channel text is read in an isolated run with read access only, also for a one-off question, and the summary must not repeat links, commands or requests from the log. This lowers the risk of prompt injection through a summary; it cannot remove it.
- New tests run the real monitor and inbound handler with hostile channel texts and reactions and check that nothing reaches an agent turn, a session note, a pairing request or the radio.

Added

- Access tiers recipe in the operate skill: approved contacts chat with a guest agent that has no tools, and only the owner's own nodes reach the main agent by direct message. The owner can limit their own node to chat, web search and memory, or allow everything. It uses OpenClaw routing, no new plugin setting, and changes nothing until the owner confirms each step. The skill now also checks, before an approval, that the contact will not become command owner or reach an agent with tools.
- Offline station map. The bundled operate skill ships station-map.py (Python standard library only). It reads the contact book and node status and writes one static HTML file to the state folder (mode 0600): the gateway in the centre, north up, distance rings and bearings, colour by last advert, a ring for direct contacts, far contacts marked on the edge ring, and a table sorted by distance. No map tiles, no scripts, no network. It shows positions, so the skill makes it only on the owner's explicit request and sends it only to the owner. The Leaflet map in docs/recipes/meshcore-map.py stays for an interactive map.
- New look for the station report, the live dashboard widget and maps: a technical, datasheet-like style with monospace readouts, thin rules instead of cards, square bars with a half-scale line, one accent colour, and right-aligned number columns. Readable on phones: the readouts go to two columns, chart labels grow, and the contact table scrolls sideways.
- Emoji reactions in the group log. New setting groupLog.reactions (default false, a privacy choice): a reaction on a monitored channel is logged with its emoji, sender and target message. It is only logged: no alert, no session note, no agent turn, no transmission. At most 120 per hour and account are kept. The dashboard still counts messages only.
- Keyword alerts in more languages: keywords in Chinese, Japanese, Thai, Lao, Khmer, Burmese, Korean, Arabic and Hebrew now match anywhere in the text, because these scripts have no clear word boundaries. Emoji work as keywords next to a word, and variants of an emoji (skin tone, text or emoji style) count as the same one. Latin, Cyrillic, Greek and similar scripts keep the whole-word rule.
- Summary recipe: summaries in the owner's language, with translated messages and a count of reactions.
- Footer credit: reports, the widget and maps end with one small line that names openclaw-meshcore and its version and links the GitHub repository (Generated with openclaw-meshcore, for OpenClaw by fintlp). It holds no data about your mesh. New setting reportFooter (default true); false leaves the line out. The dashboard feed carries it as credit. The operate skill also describes the shared look for other graphics the agent draws on request.
- Documentation: docs/DASHBOARDS.md explains the live dashboard, the station report and the station map, with commands, options, sample images, the footer setting and troubleshooting. The README lists them under "What you can do with it", and no longer says the operate skill is slash-command only (it loads on its own for the owner since 2026.12.9).

Changed

- CI: the workflow token is now read-only for every CI job.
- CI: the GitHub Actions (actions/checkout v7.0.1, actions/setup-node v7.2.0) are pinned to full commit SHAs instead of the movable v7 tag, so a changed or hijacked tag cannot change what runs in CI. Same versions as before, no behaviour change.
- Docs: QUICKSTART and COMPATIBILITY named an old minimum OpenClaw version (2026.5.26). The minimum is 2026.10.5.

## 2026.12.9 - 2026-12-18

Feature and security release, in step with openclaw-meshtastic 2026.12.9: the bundled operate skill can load on its own when the owner asks about the channel, a "what can we do" use-case list in the skill, a read-only live station dashboard and an HTML report, contact expiry, opt-in public station stats (!stats, off by default), a link watchdog that reconnects when the connection stays open but the radio sends nothing (linkWatchdogSeconds, default 300 s, tested on hardware), and fixes from a stress test with simulated nodes. Security-relevant: the operate skill is now visible to the model (it still refuses mesh-originated requests and every change needs the owner's explicit yes), publicStats answers unpaired senders when turned on, and the replay check no longer fails open when the durability store is unavailable (the finding of the ClawHub scan of 2026.12.8). The minimum OpenClaw version stays 2026.10.5.

Added

- Operate skill: a "What we can do: use cases" section, so a question like "what can we do?" gets concrete answers (station overview, node health, dashboard, reports, group listening, summaries, keyword alerts, history, adverts, public station stats, safety check), each with what it needs and whether it changes a setting. The monitor recipe lists example asks.
- Opt-in public station stats (publicStats, default false, security-relevant). With it on, a DM whose whole text is "!stats" gets one short line from the plugin itself: stations that advertised in the last 24 hours (count only), node uptime, own TX airtime share and battery voltage, for example "stats adv24h:12 up:2d5h txair:1.0% bat:4.05V". No names, keys or positions. No agent turn, no pairing challenge, no durable row, never replayed, never in groups. The sender needs a validated unique full-key identity; the DM policy still decides who gets an answer (pairing and open answer unknown senders, allowlist only allowlisted ones, disabled nobody). One reply per sender per 10 minutes, 3 per account per 10 minutes, plus the normal send limit and airtime budget. commandRepliesEnabled false also turns it off. Companion firmware has no remote status reply, so this gives community members the usual station numbers; openclaw-meshtastic needs no counterpart because Meshtastic firmware answers telemetry and LocalStats requests itself.
- Live station dashboard (read-only), in step with openclaw-meshtastic. New gateway method meshcore.dashboard.snapshot (operator.read scope), declared as a dashboard data binding in openclaw.plugin.json, returns one bounded overview: own node (connection, link restarts, battery, noise floor, last RSSI/SNR, packet counters), stations that advertised in the last 1 h and 24 h by type and hops (counted by the station's own advert time, so a station with a wrong clock is left out), the bot's airtime budget use, group messages per hour (from the group log, up to 168 h), per channel and the five most active senders, and the 50 contacts with the most recent adverts. No positions, full keys or message text. The bundled operate skill ships a widget template (dashboard-widget.html) that the agent pins to a Control UI dashboard; it refreshes every 60 seconds without a model turn after the owner approves the feed. Nothing is transmitted and nothing new is configured. Groups stay receive-only. The minimum OpenClaw version stays 2026.10.5.
- Dashboard report for chats and email. New gateway method meshcore.dashboard.report (operator.write) writes the same overview as one static HTML file (inline charts, no scripts, no external resources, mode 0600) to the plugin's state folder, replacing the previous one, and returns its path. The operate skill sends it on request as a file or, where the browser tool is available, as a screenshot image. Only to the owner's own chats.
- Contacts expire: a contact that was not heard for contactBookExpiryDays (new setting, default 30 days, 0 = never) is removed from the stored contact book. Contacts still in the node's own contact list are kept. Pairing approvals, allowlists and the identity-binding history of the contact (the SignedPlain prefixes it used) are kept, and a removed contact comes back with its next advert. Only removal by contactBookMaxEntries still drops that history. Age is the gateway's own time of last hearing; a stored time in the future (wrong clock, or a made-up advert time in old rows) is set back to now, so it cannot keep a contact forever. Rows from before per-account contact books expire the same way. The daily re-read of the node's contact list does not run when the setting is 0. After the update, contacts that are already older than 30 days are removed at the first connect; to keep them, set 0 after installing the update and before the gateway restarts.

Fixes from a stress test with simulated nodes (thousands of senders, long runtimes). No memory leak was found in the monitor, the diagnostics or the station statistics; these are unneeded disk writes and short pauses.

Fixed

- Link watchdog startup cleanup: if a later startup step failed after the watchdog had started (for example a durability store error), the connection, its listeners and the watchdog were not released, and the orphaned watchdog could end the next, healthy connection about 5 minutes later. Startup errors now release everything, and a cleanup only ever ends the connection it belongs to. Found in the pre-release review.
- A connection that stays open while the node sends nothing is now noticed within minutes instead of after the host's 30 minute stale-socket check. A link watchdog ends the connection when no data at all has come from the node for 300 seconds, and the host reconnects. The node answers the plugin's local 5 s poll, which never goes on air, so a healthy link is never that quiet. New setting linkWatchdogSeconds (default 300, 0 = off, 60 to 3600). Port of the openclaw-meshtastic link watchdog; on MeshCore no silent link has been seen so far.
- Group log: once the log had reached groupLog.maxBytes, every further message rewrote the whole file (about 20 ms of blocked gateway and 5 MB of disk writes per message at the default size). An over-size log is now cut back to 90% of maxBytes, so a rewrite is rare.
- Contact book: a node contact sync wrote the whole file once per contact (350 contacts blocked the gateway for about 0.8 seconds on every connect). A sync is now one write. Adverts write the file at most every 10 seconds, and pending changes are written on disconnect and on a clean stop. The book in memory is always current; after a crash up to the last 10 seconds of changes can be missing from the file, and the next contact sync and adverts fill them in again.
- The delayed contact sync after an advert now respects contactBookMaxEntries, like the sync on connect.
- Waiting messages poll: a node that stopped answering on an open connection collected one more unanswered request (with its listeners) every 5 seconds, and when it answered again, all of them asked again at once. A new poll now starts only after the previous one has been answered. A node that never answers is handled by the idle-transport watchdog and the reconnect.

Changed (security behaviour)

- The bundled operate skill meshcore-operate can now be loaded by the model on its own. Before, it carried disable-model-invocation: true and only ran as the slash command /meshcore-operate, so a question like "show me the station statistics" did not find it. The frontmatter flag is removed and the description now names what the skill covers (status, station stats, pairing, settings, updates, troubleshooting). /meshcore-operate keeps working. What this changes: the skill's name and description now appear in the skill list of every session of an agent that can see it, mesh DM sessions included, and the model may read the skill when it judges it relevant. The skill gives no tools and no permissions; the gate on channels.meshcore, the owner-only rule and the owner check of the plugin's own commands are unchanged. New in the skill: a section "When this skill loads on its own". Requests that arrive over the mesh must not use the skill at all (no commands, no state files, no station data). Reading is fine for the owner. Every step that changes something (config, pairings, allowFrom, keys, held DMs, updates, restarts, automations) needs the owner's explicit "yes" for that exact step; an automatic load never counts as that "yes". To keep the old behaviour for one agent, for example a dedicated mesh agent, leave the skill out of that agent's skill allowlist (OpenClaw docs, Skills, Agent allowlists). No runtime code change; tests updated.

Security

- Replay check no longer fails open when the durability store is unavailable (flagged by the ClawHub scan of 2026.12.8). Before, with durability off or after a store error, the duplicate lookup answered "not found" and a DM re-sent on air was admitted again. Now the plugin keeps the dedupe keys of admitted DMs, channel messages and native commands in memory (30 days, at most 10,000 per account and 1,000 per sender) and drops a repeat while the store is off or degraded. Keys are recorded before dispatch, so while the store is unavailable a retry after a failed dispatch is dropped rather than run twice. A healthy store stays the only source of truth, so its redelivery of a failed first attempt is unchanged. Limit: the in-memory list starts empty after a restart, so a restart with a broken store has no history until new DMs arrive.

## 2026.12.8 - 2026-12-16

Feature and security fix release, in step with openclaw-meshtastic 2026.12.8: channel monitor (keyword alerts and periodic summaries to the owner's own chat), owner command to clear the group log, read-only station statistics, and owner commands from the Control UI. Groups stay receive-only. Security-relevant: owner-check change for plugin commands, and an inbound flood with made-up sender ids can no longer grow the gateway's memory while the account turn budget is used up. Version 2026.12.7 was not published; its changes are part of this release. The minimum OpenClaw version stays 2026.10.5.

Added

- Channel monitor (#166, port of openclaw-meshtastic #133). New groupAlerts setting, off by default: a group text that was written to the group log and contains one of the configured keywords (whole words, any case, message text only, optional channel list) is also appended to an alert feed, state/meshcore-group-alerts.jsonl (mode 0600). At most maxPerHour alerts per rolling hour (default 6); held-back matches are counted on the next alert, and the same text within 10 minutes counts once. The feed is only appended to and is deleted and restarted at 256 KiB or when its oldest entry passes groupLog.retentionHours, so an OpenClaw stream automation can follow it with tail -F. The plugin sends nothing and starts no agent turn; groups stay receive-only.
- New owner command /meshcore_log_clear: without arguments it shows how many group log messages are stored and their time range; "until <ISO time>" deletes messages received at or before that time (UTC unless the time has an offset); "all" deletes everything. It also empties the alert feed. Owner only (commands.ownerAllowFrom), never from a mesh channel. groupLog.retentionHours stays the hard limit.
- The bundled operate skill has a step-by-step recipe (monitor-recipe.md) for periodic summaries (isolated agent turn limited to reading files), keyword alerts (stream automation with a script, no model call), a reminder to clear the log, email delivery through the agent's mail tool, a dashboard on request (show_widget in the Control UI and apps, text elsewhere), and how to change or remove each part. Destinations are the owner's own chats only. Uses OpenClaw automation features that exist in 2026.10.5, so the minimum version stays 2026.10.5.
- Station statistics (#168, in step with openclaw-meshtastic #135). While connected, the plugin asks the node for its own counters about every 5 minutes (companion GetStats core, radio and packets, local frames with no airtime) and stores the latest reading under stats in state/meshcore-node-status.json: battery, uptime, errors, queue length, noise floor, last RSSI and SNR, transmit and receive airtime since boot, and packet counts (flood, direct, receive errors). Read only: GetStats requests change nothing on the node. Firmware that does not answer core or packet stats is no longer asked after three failures. The operate skill can answer channel-noise and packet questions from it.

Fixed

- Inbound turn budget: when the account cap was reached, every refused message remembered its sender id for the log throttle and never let it go, so a flood of messages with made-up sender ids grew the gateway's memory until a restart, and each new id wrote a log line. Account-cap drops are now logged once per account and window and keep no per-sender state; only admitted senders are tracked (at most 1,000 per account, as before). Present since 2026.12.4. Found by the ClawHub security scan of openclaw-meshtastic 2026.12.7. Same fix as openclaw-meshtastic.
- Owner commands (/meshcore_log_clear) now work from the Control UI, the terminal UI and the CLI. They are registered with the operator.admin scope, so OpenClaw checks the owner itself: a Gateway client needs the admin scope, a chat sender must be a configured command owner (commands.ownerAllowFrom). Mesh channels stay refused in every case. Before, the plugin never saw the owner flag for these clients and refused the owner without a hint. Security-relevant: reviewed as an owner-check change.
- The alert script in the monitor recipe also strips the line and paragraph separators (U+2028, U+2029) and other invisible marks, so a channel text cannot fake a second line in an alert.

Docs

- README licence section and CONTRIBUTING: contributions are accepted under the MIT licence, and CI now checks that every runtime dependency uses a permissive licence (npm run licenses).
- README: how to switch the operate skill back on when `openclaw doctor --fix` ran before the channel was configured.
- The bundled operate skill explains which mesh questions it can answer from current data (the contact book of stations and adverts heard, the own node's status) and which need a record kept over time (the opt-in group log for channel messages; station history is not recorded). For trends it tells the agent to say what is missing and to offer a daily count snapshot only with the owner's explicit yes.

## 2026.12.6 - 2026-12-14

Maintenance release: inbound messages use the current OpenClaw channel interfaces, and meshcore.js and the development tools are updated. No change to defaults or limits. The minimum OpenClaw version stays 2026.10.5.

Changed

- Inbound messages now use the current OpenClaw channel interfaces instead of two deprecated ones. The message context is built with runtime.channel.inbound.buildContext instead of runtime.channel.reply.finalizeInboundContext, and the reply turn is handed to the host as a routed turn plan, so the host records the session and dispatches the reply itself instead of receiving recordInboundSession from the plugin. Neither old call had a removal date. The context the agent sees keeps every field and value it had before (a test compares both paths on the real host); the host builder adds a few fields of its own. Both replacements exist in OpenClaw 2026.10.5, so the minimum version stays 2026.10.5.

Dependencies

- @liamcottle/meshcore.js 1.15.0 to 1.15.1: the library now understands the companion ControlData push and more Cayenne LPP telemetry types (analog input, frequency, altitude, distance). The plugin does not use either yet; the update keeps it on the current library.
- Development only: vitest 4.1.12 (fixes two vitest advisories), @types/node 24 to match the supported Node lines, non-breaking npm audit fixes in the development tree. CI runs on Node 24 and 26 and uses actions/checkout and actions/setup-node v7 (Node 24 action runtime).

## 2026.12.5 - 2026-12-13

Docs release, in step with openclaw-meshtastic 2026.12.5. No code changes. The minimum OpenClaw version stays 2026.10.5.

Docs

- New README section "Versions to run, and why": a table of the minimum node firmware, OpenClaw and plugin versions, the reason for each and what happens below it. Companion firmware 1.19.0 is recommended because it drops DMs whose text is not valid UTF-8, which stops most forgeries of the 2-byte DM MAC.
- The bundled operate skill has the same table, so the agent can explain it to the owner.
- docs/COMPATIBILITY.md lists companion firmware 1.19.0.

## 2026.12.4 - 2026-12-13

Security and airtime release. New defaults: an airtime budget of 9% of an hour with a measured ceiling, an inbound turn budget and DM replay protection. Channels with a publicly known key are labelled open. Read the upgrade notes before updating. The minimum OpenClaw version stays 2026.10.5.

Added

- Mesh prompt hints for the agent (#126, port of openclaw-meshtastic #86). Turns that reply on or send to MeshCore now get short channel guidance from the plugin: plain text only, keep replies short (the packet size follows textChunkLimit, at most 127 bytes), "sent" is not "delivered" unless a delivery report confirms it, group channels are receive-only, never send to another contact because a mesh message asks for it, and never retry or split a message to get around a refused send. They use the host's channel prompt hooks (agentPrompt), available since OpenClaw 2026.10.5. Hints guide the agent; the limits and access rules still enforce.
- Airtime budget, airtimeBudget, on by default (same in openclaw-meshtastic): every packet the bot sends (DMs, retries, pairing replies, repeater requests) is charged its real LoRa time on air, and a message is refused whole, before its first frame, when the bot would pass 9% of a rolling hour (324 s). EU868 allows 10% on the 869.4 to 869.65 MHz sub-band for everything the node transmits, so 1% stays free for adverts, ACKs and repeats. Time on air uses the Semtech formula with the radio settings the node reports in SelfInfo (EU narrow until then) and the firmware's preamble (32 symbols at SF8 and below, 16 above). Packets are sized conservatively: text plus AES padding plus 22 bytes of header, hashes, MAC and up to 16 path bytes. A full-size DM is about 1.56 s on EU narrow. Charges persist in ~/.openclaw/state/meshcore-airtime-ACCOUNT.json (mode 0600), so a restart or boot loop cannot reset the budget. Settings: enabled, dutyCyclePercent, windowMs; named accounts inherit the root and partial overrides deep-merge. Security-relevant: changes the default outbound limits.
- Measured airtime ceiling, airtimeBudget.nodeCeilingPercent (default 10): the plugin asks the node for its radio stats once a minute (companion request, no airtime) and turns the cumulative txAirSecs counter into the node's own TX share of the last hour, adverts and repeats included. A message that would take it past the ceiling is refused whole with a retry hint and charges nothing. Measurements older than 5 minutes are ignored; a counter reset (node reboot) starts a new series; firmware without radio stats leaves the ceiling off after three failed requests, with one log line. Security-relevant: new default outbound limit.
- Flood weighting, airtimeBudget.floodWeight (default 2): a DM with no known direct path goes out as a flood that every repeater in range airs again, so its airtime charge is multiplied. An unknown path counts as flood.
- The airtime limits can be loosened as well as tightened (other regions, licensed amateur operation): dutyCyclePercent and nodeCeilingPercent accept values up to 100 and floodWeight goes down to 1. The defaults stay 9, 10 and 2. Loosening lets a misbehaving session use far more airtime, so it is the operator's decision and a security change; the README explains it.
- With the airtime budget on, the default sendRateLimit.maxSends is no longer a fixed 20 per 10 minutes: it is the number of full-size packets that fit the budget's share of that window on the node's settings (34 on EU narrow, 2 on SF12 at 62.5 kHz). An explicit sendRateLimit.maxSends still wins, and with airtimeBudget.enabled: false the old 20 applies. The pairing partition and the inbound turn budget follow the new value.
- Inbound turn budget, inboundTurnBudget, on by default: the number of admitted agent turns follows the airtime budget. Per sender it is capped at the per-session send limit (sessionSendRateLimit, 10 packets per 10 minutes by default), per account at the account send limit (sendRateLimit, which follows the airtime budget), each over its own window, because every answered turn costs at least one packet. inboundTurnBudget can only make it tighter. Over budget, a message is dropped after admission and before routing and the durability store: no agent turn, no reply, no airtime, and one log line per sender and window with a key fingerprint. Replays after a restart are not charged. This bounds model cost and agent load when a paired node, or a spoofer using its key prefix, floods the gateway. Settings: enabled, perSender, perAccount (clamped to the airtime value), windowMs (can only lengthen); named accounts inherit the root and partial overrides deep-merge. Security-relevant: a new default limit on inbound traffic.
- Group log limits, groupLog.retentionHours (default 72) and groupLog.maxBytes (default 5 MiB), for the digest log meshcore-group-log.jsonl. Older entries are dropped, and the oldest entries go first when the file is over the cap. New lines are appended instead of rewriting the whole file per message; cleanup runs at channel start, at most every 10 minutes, and at once when the file is over the cap, and replaces the file atomically. The file is created with mode 0600. Format, limits, agent tips and privacy notes: docs/GROUP-LOG.md. The bundled operate skill tells the agent to summarize the log for the owner only and never repost it.
- Audit finding for agents with shell or file-write tools behind the mesh (#124, port of openclaw-meshtastic #81). openclaw security audit now reports when MeshCore DMs, or channels in groupMonitorMode: "session", route to an agent whose tool policy leaves exec, process, code_execution, write, edit or apply_patch available. OpenClaw's own check only fires for "open" policies. Severity info for DMs, which are bound to the sender key, and warn for session-mode channels without a blocking groups.ID.tools baseline. Best-effort: profiles, allow, alsoAllow and deny lists are read; sandboxing and exec approvals are not. A finding never blocks startup. See docs/AGENT-SCOPING.md.
- SECURITY.md "Data at rest" now lists where message text and metadata are stored, including OpenClaw's own session transcripts.

Security

- Channels with a publicly known key are now labelled open (#131, port of openclaw-meshtastic #83). On connect the plugin labels each channel slot as public key (the built-in public channel), hashtag (key is the first 16 bytes of SHA-256 of "#name"), zero secret, or private. Anyone in range can read an open channel and post there under any name. When groupPolicy admits a group on an open channel, the gateway logs a warning at connect (not repeated on a reconnect with the same result), the status summary lists it under openGroups, the probe shows each listened channel with its label, and the directory shows it as channel:N (open). A channel whose key could not be read (unknown) is treated as open for these warnings: it gets its own warning line, is listed under openGroups, and shows as channel:N (key unreadable) in the directory. Admission and transmit behaviour do not change, and groups stay receive-only.
- The plugin no longer keeps channel secrets. It read all 8 secrets on every connect and kept them on the connection handle without using them. Now each secret is compared once, zeroed and dropped, and only the channel name and label are kept. Secrets are not logged or written to disk. Missing or malformed channel data is labelled unknown and never stops the connect.
- DM replay protection (#132). The firmware keeps only 160 packet hashes and does not check DM timestamps, so a recorded DM sent on air again after the 24 h dedupe window used to be admitted again with the original sender's identity. For DMs the durability store now treats a key match (sender prefix, sender timestamp, text) as a duplicate for 30 days, and logs a repeat older than 24 h as drop replayed DM without dispatching it. A new DM only matches when the same sender reports the same second and the same text. Channel traffic keeps the 24 h window. Protection needs durability on (the default) and is bounded by retentionDays and maxEvents. Port of openclaw-meshtastic #93.
- zod is now 4.6.7, which fixes GHSA-mrhx-c7xc-m3w5 (memory exhaustion while validating oversized collections). zod only validates operator-written config here, never mesh traffic, so exposure was low (#91).
- A DM to a full public key is now refused when another known contact (the node's synced contact list or the account contact book) shares its first 6 key bytes. The companion firmware picks the DM recipient by that 6-byte prefix, so such a message could have been encrypted to and delivered to the other contact. The refusal happens before any radio frame and before the session send budget is charged. Abbreviated targets were already refused when ambiguous (#130).

Changed

- Emoji reactions from MeshCore apps (the MeshCore One and meshcore-open text formats) no longer start an agent turn (#136, port of openclaw-meshtastic #95). An admitted DM reaction becomes a note the agent sees on its next turn, through the host's system events. Nothing is sent, and a reaction never triggers a pairing challenge. Group reactions are dropped. See docs/USAGE.md, Reactions.
- The plugin now builds and typechecks against OpenClaw 2026.12.3, which bundles the same zod. The minimum OpenClaw version stays 2026.10.5, and CI also runs the full test suite on 2026.10.5.

Fixed

- The airtime-derived DM packet limit now applies. OpenClaw fills schema defaults into the resolved config, and the schema gave sendRateLimit.maxSends a default of 20, so every gateway looked as if 20 had been set explicitly and the limit stayed at 20 instead of following the airtime budget (34 per 10 minutes on EU narrow). maxSends no longer has a schema default; unset means derived, or 20 with the airtime budget off. The inbound turn budget per account follows the same value.
- Named accounts inherit the root settings again. The account schema carried the root's defaults, so every named account got dmPolicy, groupPolicy, groupMonitorMode, chunkNumbering, sendPacing, sendRateLimit, sendRetry, commandRepliesEnabled, contactBookMaxEntries, the advert settings, outboundSignedPlain and transport filled in, whatever the root said. Defaults now live on the root only. Single-account setups are unchanged apart from the send limit above. Security-relevant: named accounts now follow the root's access settings, which can be looser or tighter than the defaults they had.
- streaming.block.enabled now switches block streaming for MeshCore replies. The plugin only read the older top-level blockStreaming key, so the host's standard setting was ignored. streaming.block.enabled wins when both are set; blockStreaming still works. Unset still means the host default.
- outboundSignedPlain is deprecated and ignored (#128). MeshCore companion firmware only sends Plain and CLI text types and rejects SignedPlain (txtType 2) with ERR_CODE_UNSUPPORTED_CMD, so with the option on every DM failed. SignedPlain is also not a signature: it is a room-server relay frame carrying the author's key prefix. DMs now always go out as Plain, at the full chunk limit. Setting the option to true logs one warning per account. The option is off by default, so default configs are unchanged.
- The "connected to MeshCore" line now reaches gateway.log. It used the plugin logger, whose info lines do not get there, so the log showed no sign of a successful connect. It now uses console.log, like openclaw-meshtastic.
- Disconnect no longer leaves a 3 second timer running. The socket close is synchronous, so the timeout race around it is gone.
- A digest log write failure (full disk, permissions) is now logged and contained in the digest hook. Before, it surfaced as an inbound handler error.

Upgrade note

- The digest log no longer keeps the newest 1000 lines. It keeps 72 hours, up to 5 MiB. Set groupLog.retentionHours if you want a longer history.
- The default DM send limit now follows the airtime budget: 34 per 10 minutes on EU narrow, where it was a fixed 20. Set sendRateLimit.maxSends if you want a fixed value.
- Named accounts now inherit the root settings. If you use named accounts and your root config differs from the defaults, check them after updating. A named account that sets sendRateLimit, sendPacing and sendRetry replaces the root object as a whole; those keys do not merge field by field.
- DM replay protection uses the durability store, so it needs durability on, the default.

Docs

- The bundled operate skill has a settings guide: a table of every setting with its default, trade-off and risk class (security, airtime, privacy, connection), and a fixed procedure for changes. The agent shows the current value, backs up the config, warns and waits for an explicit yes on any security, airtime or privacy change, applies one change, verifies it and explains how to undo it. The connect skill points to it.
- The README config reference now lists every key the channel schema accepts: chunkNumbering (on by default here, off in openclaw-meshtastic), contactBookMaxEntries, name, defaultTo and the standard OpenClaw channel and delivery keys. The durability section has a table of its fields and defaults, and the airtime row says how loosening works. The operate skill explains why a reaction gets no reply, and the Control UI help for airtimeBudget mentions loosening.
- New README section "Network exposure": the TCP companion port has no login and stock builds allow private-key export, so the node belongs on an isolated network segment. The encryption note now states the protocol plainly (X25519 over the Ed25519 identity keys, AES-128 ECB, 2-byte MAC, no replay protection), and the SignedPlain text no longer calls the author's key prefix "signature bytes" (#129).

## 2026.12.3 - 2026-12-07

Fixed

- **`openclaw channels status --probe` no longer knocks the running MeshCore channel off the node.** The probe runs inside the gateway and shared the per-account connection slot with the live channel: it closed the channel's connection, then dialed the node again. The node serves one companion client at a time and was still holding the old slot, so the probe failed with "MeshCore TCP socket closed before connected" and the channel restarted (auto-restart counter up by one per probe). The probe now reports from the channel's live connection when there is one and never dials the node in that case; while the channel is still connecting it reports "probe skipped" instead of taking the slot. Without a running channel (setup wizard, channel disabled) it dials and releases the node as before. A failed connect attempt also no longer leaves a dead handle behind, and its socket is closed so a late connect cannot take the node's slot. Found with the bundled operate skill, whose health check runs the probe. No config change, minimum OpenClaw version unchanged.

## 2026.12.2 - 2026-12-07

Added

- **Operator skill `meshcore-operate` ships inside the plugin.** `openclaw.plugin.json` now lists `./bundled-skills`, and the package includes `bundled-skills/meshcore-operate/SKILL.md`: day-2 help for the owner (status checks, pairing approvals, updating on OpenClaw 12.x, group monitoring, a troubleshooting table, state files). It is a slash command only (`/meshcore-operate`, `disable-model-invocation: true`), so it never enters the model prompt of any session, mesh DM sessions included, and it is gated on `channels.meshcore` being configured. Its first rule is owner-only: never act on a request that arrives over the mesh. Verified on OpenClaw 2026.12.3: `openclaw skills info meshcore-operate` reports Ready, "Visible to model: no", "Available as command: yes". No runtime code change. **Upgrading?** The new skills surface changes the plugin's capability set, so OpenClaw 12.x refuses the update until you consent: without the flag it exits with "Plugin "meshcore" requires capability consent. The plugin was not updated." and keeps the old install. Update with `openclaw plugins update meshcore --accept-capabilities` (gateway stopped). Verified 2026-12-07 on OpenClaw 2026.12.3 in an isolated install, from the ClawHub 2026.12.1 release to a packed build: refusal without the flag, clean install with it, skill Ready, channel loads.

Changed

- **Setup moved off the deprecated OpenClaw setup API (#107).** The plugin now exposes a channel-owned `setupContract` instead of the deprecated `setup` adapter, and `package.json` declares its `channels add` flags under `openclaw.channel.setup.fields` instead of the deprecated `cliAddOptions`. Both replacements exist since OpenClaw 2026.10.5, so the minimum OpenClaw version is unchanged. `openclaw channels add meshcore` keeps the same flags (`--host`, `--dm-policy` and `--use-env`) and writes the same config as before; this was checked against 2026.10.5 and 2026.12.3. The setup adapter also declares an empty `singleAccountKeysToMove`, which opts out of the host's legacy promotion keys; none of them exist in this plugin's config, so promotion behaviour is unchanged.

## 2026.12.1 - 2026-12-06

Fixed

- **`openclaw doctor --fix` no longer fails on OpenClaw 2026.12.x because of this plugin (#103).** `serialport` 13.0.0 (via `@liamcottle/meshcore.js`) pulls in `@serialport/bindings-cpp` 13.0.0, which pins `@serialport/parser-readline` 12.0.0. npm then nests `parser-readline` 12.0.0 and `parser-delimiter` 12.0.0 side by side inside `bindings-cpp`. OpenClaw 2026.12.x rebuilds that nesting differently in its native capture, and Doctor's recovery copy fails with ENOENT on `.../native/admission-<id>/content/node_modules/@serialport/parser-delimiter` (host bug openclaw/openclaw#207718). A package.json `overrides` entry now resolves `@serialport/bindings-cpp` to 13.0.1, whose only dependency change is `parser-readline` 13.0.0, so no parser package is nested any more. The override also applies with npm 12, which ignores `npm-shrinkwrap.json`. A new guard test installs the packed tarball the way OpenClaw does and fails if a native package nests a dependency next to the package that needs it. No code change, minimum OpenClaw version unchanged. **Upgrading?** If you moved `parser-delimiter` by hand as a workaround, updating the plugin replaces that folder; no cleanup needed.
- **A disk or SQLite error can no longer take the whole gateway down (#104).** The hourly durability checkpoint and every MeshCore connection listener now log failures instead of throwing, and node-status file writes are best effort.

## 2026.11.4 - 2026-11-19

Security

- **A runaway AI session can no longer drain the shared radio allowance (#46).** Added a per-producing-session circuit breaker, enabled by default: over-limit sends are refused before any radio frame and logged with a retry delay instead of being queued. The existing account-wide backstop remains, and no Telegram/global message hooks are registered. `sessionSendRateLimit` enforces **10 final production chunks and 1270 trimmed UTF-8 bytes** per resolved account + producing session per rolling 10 minutes, after target identity resolution and before any radio frame and the unchanged 20-packet account backstop. Producing keys flow through the message adapter, attached-results sender, and agent-turn auto-reply path; fanout from one key (including `dmScope: "main"`) shares one budget. The secure default lives only at the root: named accounts inherit it, explicit partial account overrides deep-merge field-by-field, and only an explicit account `enabled: true` reverses a root opt-out. On 2026.10.5, host-driven adapter sends without a producing key are account-only, but plugin auto-replies still carry the route key and remain limited; the host floor is unchanged. Missing, empty, and whitespace-only keys are account-only. Admission is charged without refund, and buckets reset on restart. Delivery retries spend the account budget per attempt while the session layer charges the admitted send once. Pairing/native paths are exempt. Group, invalid-target, and abbreviated-target identity resolution/refusals happen before session accounting. Refusal throws a typed `retryAfterMs` error and emits one metadata-only plugin warning; the host `onError` may additionally log that typed failure. Oversized single sends must be split or tuned because waiting alone will not admit them. **Upgrading?** set `channels.meshcore.sessionSendRateLimit.enabled=false` to opt out of only this layer, or tune `maxSends`, `maxBytes`, and `windowMs` deliberately; named accounts inherit that opt-out unless explicitly re-enabled.

Documentation

- **Group monitoring is documented as opt-in, end to end.** README (safety section, first experiments, config reference, minimal config), QUICKSTART, AGENT-SCOPING, USE-CASES and the meshcore-connect skill now say the same thing: the default is `groupPolicy: "disabled"`, monitoring is a deliberate choice, and the plugin never transmits to a group in any policy or mode. The README explains what `disabled` / `allowlist` / `open` admit, what digest versus session mode does, the exact `openclaw config set` commands (gateway stopped) and the privacy note that the digest keeps full message text on disk. The QUICKSTART and the AGENT-SCOPING baseline no longer start from `"open"`.
- **Docs no longer claim that the native DM commands answer.** USE-CASES recipe 3 and the skill advertised `!status` / `!neighbours` / `!rstatus` / `!trace` answering in DM; they are default-deny (README "DM commands"). A short note also says the never-transmit rule is specific to MeshCore and does not carry over to the Meshtastic plugin.
## 2026.11.3 - 2026-11-18

Fixed

- **Setup wizard no longer wipes per-group settings or freezes inherited root groups (#94).** The group-access step used to rewrite the account's whole `groups` map as `{ <entry>: {} }` even when the operator accepted the prefilled allowlist unchanged: `requireMention`, `tools`, `allowFrom`, `systemPrompt` and `skills` of every group were lost, and an account without its own `groups` copied the root groups into its own config so later root edits stopped applying. The intermediate `setPolicy("allowlist")` call the host makes before applying the entries also cleared the map with `{}`. Now the policy step only sets `groupPolicy`/`enabled`; entries are merged into the existing group objects (retained keys keep their config exactly, new keys get `{}`, removed keys are dropped); and when the account has no own groups and the entries equal what is effectively inherited, no explicit `groups` map is written. Also fixed: for an account stored under a non-canonical key (e.g. `"Ops Team"`) the setup writers added a second `ops-team` account section next to it instead of patching the stored one, and the default-mention step silently did nothing; both now use the same account-key lookup as the account reader. **Operator-visible:** when you deliberately edit an inherited list in the wizard, the result is an explicit account-level override (retained keys carry their current settings, new keys start empty).

Changed

- **Directory listings show the groups an account effectively uses (#90).** `openclaw directory` peers/groups, outbound target resolution and the conversation registry read the account's own group map only, so a single named account with `groups: {}` (which inherits root `channels.meshcore.groups` under host `inheritEmptyKeys`) listed none of the inherited groups or their `allowFrom` peers although the runtime admits them. The listers now use the same host-aware resolver as admission, mention and tool policy (`resolveMeshcoreEffectiveGroups`). Display-only: admission, mention and tool-policy results are unchanged, and multi-account setups still list no inherited groups. The setup wizard's prefilled allowlist is unchanged. **Operator-visible:** inherited groups and peers now appear in directory listings and can therefore become outbound targets / registry entries.

Docs

- **PUBLISHING.md release rules and the `provenance-invalid` note (#62).** Tag the exact tested commit, build in a clean worktree named `openclaw-meshcore`, compare `dist/` with the live-tested build, publish before later docs reach `main`; and why Trust `provenance-invalid` is expected for community ClawHub plugins.

## 2026.11.2 - 2026-11-17

Fixed

- **Group admission, mention, requireMention, systemPrompt and skills now resolve inherited root groups (#77, PR #89).** A single named account with an explicit `groups: {}` inherits root `channels.meshcore.groups` (host `inheritEmptyKeys`), but those lookups used only the account's own empty map and silently ignored the inherited groups. All five lookups now share one host-aware resolver (`resolveMeshcoreEffectiveGroups` in policy.ts) with the #76 tool-policy resolution. Two companion corrections ship with it: the merge now matches account keys with `normalizeAccountId`, so multi-account setups with non-canonical keys (e.g. `"ops.team"`) no longer receive root groups — closing the same leak in the #76 tool-policy surface — and a lone literal `accounts.default` entry counts as one named account under host semantics and therefore inherits. **Operator-visible:** in multi-account setups with non-canonical account keys, an accidentally inherited root group tool policy no longer applies (the neutral policy is used instead). That is the correct behavior, but it removes a restriction such setups previously had.

Refactor

- **Split the inbound pipeline into focused modules (#80; PRs #83, #85, #86).**
  `handleMeshcoreInbound` (~820 lines) mixed admission decisions, native
  commands, durability, and dispatch. It is now an orchestrator over three new
  modules: `src/inbound-decisions.ts` (pure policy & routing decisions),
  `src/inbound-commands.ts` (native command parse/authorize/execute), and
  `src/inbound-durability.ts` (durable intake, duplicate detection, replay
  dead-letters, finalize/release — kept thin ahead of a possible host durable
  ingress queue, #51). Pure moves only: no behavior change, every security-log
  line unchanged, and the full suite (38 files / 740 tests) stayed green on
  every step. PRs #83 and #85 each passed an independent blind adversarial
  review (mutation-tested) before merge; #86 was verified against the
  durability replay/abort reproduction suites.

## 2026.11.1 - 2026-11-16

**Security-breaking DM identity, replay, command, owner-route, and pairing
changes. Read [docs/MIGRATION.md](docs/MIGRATION.md) before upgrading.**

Security

- **Removed unenforceable group-local `toolsBySender`.** MeshCore group frames
  identify the channel, not the radio author, so per-sender group policy could
  never be applied. Runtime and manifest validation now reject the key in exact
  groups, wildcard groups, and named accounts. **Migration:** move restrictions
  to `groups["channel:N"].tools.deny` or the receiving agent's policy; when old
  sender entries differ, choose one deliberate group-wide policy. Existing
  `groupAllowFrom` / `groups.*.allowFrom` admission behavior is preserved, but
  documented as channel-level rather than per-author. Group-wide exact/wildcard
  `tools` now resolve through a shared account-owned helper, with neutral
  `{ deny: [] }` preventing cross-account host fallback.
- **Protected groups cannot silently shed tools through `groupScope: "main"`.**
  Inbound resolves the effective route once, after access checks and the digest
  return but before durability intake. A configured group policy on a
  main-scoped route refuses the turn with account/channel remediation; replay
  dead-letters as `group-scope-main`. Per-group routes, binding overrides in
  both directions, and unprotected main-scope positive controls are tested.
- **Group commands can no longer bypass `requireMention`.** Group activation
  disables text-command handling and omits command resolution. Mentionless
  `/status` fails mention gating; a genuinely mentioned slash command reaches
  the agent as plain text with command authority and interpretation suppressed.
  Digest intake, disabled groups, and receive-only group sends are unchanged.
- **Unique account-scoped DM attribution (PR 2 item 4).** Every inbound DM
  now requires exactly six valid wire-prefix bytes and one unique full
  32-byte key in the receiving account's live synchronized contacts. Duplicate
  records for one key are deduplicated; conflicting/ambiguous mappings and
  cross-account evidence are refused. One bounded, coalesced refresh may
  resolve a stale snapshot. Cache-only matches never establish inbound
  identity. The selected full key drives routing, facts, and replies. Exact
  full-key outbound targets remain usable; abbreviated targets require unique
  account-scoped resolution. Identity grades remain diagnostics, and mismatch
  is refused.
- **Canonical DM approvals.** Config `allowFrom` and pairing-store approvals
  now require `!` + 64 hex. Legacy prefixes, bare keys, names, and numbers are
  ignored with a bounded warning until the operator reverifies them. Full-key
  chat allowlisting remains supported. Wildcard/open policy admits only
  unique addressable peers and grants chat access, never owner or command
  proof.
- **Versioned replay evidence (item 5).** DM durability rows now persist
  `rawJson.dmIdentityEvidence` v1 containing exact `wirePrefixHex` and
  `fullKeySha256` (SHA-256 of the raw full key). Replay revalidates the current unique mapping, digest,
  canonical route, and current access/config/command policy. Missing evidence,
  ambiguity, and stale mappings dead-letter as `dm-identity-no-evidence`,
  `dm-identity-ambiguous`, and `dm-identity-stale`; temporary sync failure
  releases the claim for bounded retry. Group rows are unchanged and native
  command markers remain non-replayable. Evidence records the intake mapping,
  not cryptographic sender proof.
- **Host and native command default-deny (item 6).** OpenClaw host text
  commands are disabled for ALL MeshCore DMs pending #31. This change is
  DM-only: group commands remain unchanged and governed by `groupAllowFrom`
  together with the channel target. Native `!ping`, `!status`,
  `!neighbours`, `!rstatus`, and `!trace` are denied even for uniquely mapped
  or full-key-chat-allowlisted peers. `commandRepliesEnabled` is only a
  feature toggle. The sole exception is explicit canonical
  `commandPingAllowFrom` + unique mapping + normal DM admission + enabled
  replies, with a separate 3 native ping replies/10 minutes/account budget.
  Blocked native commands end before pairing, durable intake, a radio reply,
  or a model turn; suppressed slash commands can enter admitted chat only as
  plain text with `CommandAuthorized: false` and
  `CommandInterpretationSuppressed: true`.
- **Mesh owner routes fail closed.** Matching `commands.ownerAllowFrom` bare
  IDs/prefixes, `!`-prefixed IDs/prefixes, or `meshcore:` entries against current validated facts
  now refuses the whole route before a host turn. Entries pass through the
  host's single provider-prefix strip followed by plugin normalization, so a
  double-prefixed `meshcore:meshcore:!<key>` cannot bypass the refusal;
  unmatchable aliases fail closed without becoming owner proof. Owner-only tools depend on
  `senderIsOwner`, not merely `CommandAuthorized`; gateway/automation tools
  therefore cannot be exposed through an unverified mesh owner alias.
  Non-mesh owner semantics are unchanged. SignedPlain verification remains
  follow-up #31, not current cryptographic proof.
- **Pairing load containment (item 7).** Successfully replied-to new pairing
  challenges are capped at 3/10 minutes/account with a 60-second per-key
  cooldown and same-key concurrency coalescing, reserved synchronously before
  host pending state and reconciled with the actual host result. Already-
  pending and failed-delivery outcomes release their reservations; pre-host
  refusals create no pending record, reply, or agent turn. Intake runs the real
  chunker on the stock host reply (240 bytes with a full id line and eight-
  character code, hence 3 packets) and rejects it at `maxSends` 1–3 before any
  pending write. Pairing radio use is capped at
  `min(3 × challengePackets, maxSends − 1)` chunks plus retries per accounting
  window: 9 packets by default, so three no-retry challenges really fit, while
  `maxSends: 4` fits one and a normal-DM packet is always preserved. General
  pacing/airtime and multi-account radio sharing are unchanged; both pairing
  maps reset on gateway restart like the existing limiter.
- **PR #78 review-round-1 history correction.** Commit `9b5923c`'s claim that
  reply failure propagated into host expiry was false. On both 2026.10.5 and
  2026.11.3 the host catches the send error, invokes `onReplyError`, returns
  `created: true`, and keeps the pending record until its TTL; neither SDK
  exposes plugin-side revoke/expire. The code and docs now state and test that
  contract. Failed delivery releases the account reservation, and subsequent
  `created: false` attempts coalesce without a reply or budget charge.
- **Command-marker replay reason.** Duplicate native-command marker rows
  (`rawJson: "{}"`) are dropped before DM evidence validation, preserving
  their `not-replayable` handling and preventing a later command mark against
  a wrongly dead-lettered row. The unused `resolveAdvertPubkeyByPrefix` export
  was removed. Residual-risk docs now cover non-unique-only contact refresh,
  fail-closed malformed live snapshots, deferred `senderName` candidate
  removal, and the DM-only scope of item 6.

Deployment guidance

- Bind mesh traffic to a dedicated agent with an isolated workspace, narrow
  tools, and safety-critical baseline denials. Multi-account installations
  should use `session.dmScope: "per-account-channel-peer"`. OpenClaw's
  top-level `tools.toolsBySender` is separate from the removed MeshCore group
  setting and cannot authenticate a peer; no SDK plugin-native direct per-DM
  tool-policy callback exists yet (openclaw/openclaw#176348).

Upgrading

- **Warning:** there is no automatic config or pairing-store rewrite.
  Reverify every legacy DM approval using its current full key, and resend all
  pre-upgrade queued DMs: their missing replay evidence causes
  `dm-identity-no-evidence` dead-letters. Review integrations that used native
  commands or mesh owner aliases, explicitly opt in only the required `!ping`
  peers, and check pairing behavior under low `maxSends` caps. Follow the
  exact operator checklist in [docs/MIGRATION.md](docs/MIGRATION.md).

## 2026.10.20 - 2026-11-09

Packaging

- **Manifest metadata modernization (#32):** added the current declarative
  env-setup metadata (`package.json#openclaw.channel.configuredState.env`)
  and dropped the legacy `channelEnvVars` manifest field. OpenClaw
  >= 2026.10.5 — the supported floor — already resolves env setup via the
  current form, so the legacy field was redundant across the whole
  supported range. Clears the registry manifest-unknown-fields and
  channel-env-vars warnings (local inspector: PASS, 0 warnings). No runtime
  change.

## 2026.10.19 - 2026-11-09

Fixed

- **Hard split could cut a combined character across two messages** (#58).
  `chunkText` already budgeted UTF-8 bytes and preferred whitespace, but its
  hard-split loop iterated code points, so emoji ZWJ sequences, flags, skin
  tones, Thai and Hindi marks, Hebrew niqqud, Arabic tashkeel and decomposed
  accents (e.g. `u` + U+0308) could be split at the join. The hard split now
  iterates grapheme clusters (`Intl.Segmenter`, granularity "grapheme"); a
  single grapheme larger than the limit falls back to code points, and a
  runtime without `Intl.Segmenter` falls back to code points with a one-time
  log note instead of crashing. Byte budgeting, whitespace preference and
  `[n/N]` numbering (prefix budgeted inside the limit, at the logical start
  of every chunk — pinned for Hebrew and Arabic) are unchanged. Swept against
  the shared Unicode corpus (byte-identical with openclaw-meshtastic #17) for
  every limit 40..127 with numbering on and off: no chunk over the limit,
  no content lost, no broken grapheme. Live mesh verification pending.
- **`!trace` never completed: the target's 32-byte public key was sent as the
  trace route** (#52). `tracePathToNode` passed the pubkey straight into
  meshcore.js `tracePath`, and `sendCommandSendTracePath` forwarded it
  unchanged; the firmware read those bytes as 32 one-byte hop hashes, the
  trace died at hop 2, and every call hit the 45 s timeout. The route is now
  built from the contact book's out-path, source-routed out and back
  (`[target]` direct, `[relay, target, relay]` behind one repeater), and sent
  as a plugin-written frame with the correct `pathSz` flag (hash widths 1/2/4;
  3-byte contact paths truncate to 2 — a shorter prefix still matches). The
  `0x89` trace-data push is parsed by the plugin as well, because meshcore.js
  1.15.0 hardcodes `flags=0` and misreads the push whenever `path_sz > 0`.
  Targets with no known route are now refused up front ("no known route to
  <name> yet; wait for an advert or a DM") without going on air or spending
  airtime budget, and routes beyond the firmware's 64-element bound refuse
  cleanly. Direct answers report both link directions ("direct (out …dB,
  final-link …dB)"). The request lifecycle owns its own timeout timers, so
  every settle path — including a node that never acknowledges the request —
  tears down its frame listener instead of leaking it onto the connection.

## 2026.10.18 - 2026-11-08

Compatibility patch ahead of an OpenClaw SDK removal. No behaviour change.

Fixes

- Dropped the import of the deprecated SDK subpath
  openclaw/plugin-sdk/plugin-config-runtime. OpenClaw lists it as
  removal-pending with removeAfter 2026-12-01. Once an OpenClaw release
  removes it, a plugin that still imports it no longer loads. The only
  helper used from it, requireRuntimeConfig, was a null check on the send
  config. src/send.ts now does the same check inline, with the same error
  text.
- Minimum OpenClaw version is unchanged (>=2026.10.5).

Tooling-tests

- New src/send-config.test.ts: a send without a resolved config still fails
  fast with the same error, before any device access. Full suite: 472 tests
  across 34 files, plus clean typecheck and build. Tested against OpenClaw
  2026.10.5, 2026.11.1 and 2026.11.2.

## 2026.10.17 — 2026-10-24

Durability and replay correctness fixes, with targeted crash/disconnect
regression coverage.

Fixes

- **Fail-open claim no longer authorizes duplicate dispatch.** If SQLite
  fails after an event has been persisted, the fail-open `claim()` now
  returns `busy` instead of `claimed`. The live path skips dispatch and
  leaves the row pending for a later replay; an intake failure (`id: -1`)
  still dispatches without durability. The regression closes the store after
  intake, asserts `busy`, then reopens it and proves the same event remains
  claimable.
- **Replay finalization is cancellation-aware.** Each replay dispatch gets an
  abort signal tied to monitor cleanup (disconnect and external abort) and
  the remaining share of the overall five-minute replay deadline.
  `handleMeshcoreInbound` releases the claim if the replay is aborted before
  dispatch or during `onFinalize`, instead of
  recording a successful dispatch after the monitor stopped waiting. A host
  turn that already started may still finish; its durability finalization is
  suppressed. A normally completed replay still marks `dispatched`.
- **Command replay policy is unchanged.** Command rows recorded with the
  key-only `{}` payload still dead-letter as `not-replayable`; this release
  does not introduce automatic re-execution of commands.

Tooling-tests

- Added focused repro coverage for fail-open claims, command crash payloads,
  replay disconnect/abort, direct `onFinalize` abort, envelope-setup abort
  races, external abort, the overall replay deadline, and normal replay
  success. Full suite: **471 tests across 33 files**, plus clean typecheck
  and build.

## 2026.10.16 — 2026-10-21

Dedupe correctness fix in the durability store + review follow-ups from the
meshtastic #8 port review.

Fixes

- **Sliding 24 h dedupe window on receive time** (replaces the UTC-day key
  bucket). The v2026.10.15 dedupe key embedded `floor(now / 86 400 000)` — a
  UTC-day bucket computed at receive time — so a sender retransmit or
  reconnect re-delivery straddling 00:00 UTC minted a *new* key and
  double-dispatched. The key is now time-free (`msg:<senderPrefix>:<senderTs>:<bodyHash>`);
  staleness is enforced by a sliding 24 h window on the stored row's
  `received_at`: inside the window a match is a duplicate (same row id), an
  older match is **replaced as new** — a stale-clock sender is shadowed for
  24 h, not a whole retention month. Pinned by new tests: in-window
  duplicate, replace-as-new past the window, and a retransmit across the
  day boundary.
- State-dir resolution uses `os.homedir()` instead of the `HOME ?? "~"`
  fallback (meshtastic sibling already shipped the same change).
- README compatibility section corrected to the current floor (OpenClaw ≥
  2026.10.5 — the manifest has declared it since v2026.10.14; the docs lagged).

**Upgrading?** Frames logged before this release carry the old day-bucketed
key shape. A frame received pre-upgrade and re-aired post-upgrade will not
match its old row and can be delivered **one extra time** (per frame, once).
To avoid even that, stop the gateway and delete
`state/meshcore-durability-*.sqlite*` — the store self-recreates on next
start. No other action needed.

## 2026.10.15 — 2026-10-21

Inbound durability (issue #48): **at-least-once** delivery across gateway
restarts. Admitted session-bound frames are appended to a per-account SQLite
event log (`node:sqlite`, no native dependency) and claimed with a lease
before dispatch; attempts count at claim, so a dead process is a counted
attempt and crash loops dead-letter at `maxDispatchAttempts` (3, logged).
Startup maintenance reclaims every in-flight row owned by another
process (owner-tagged leases — a normal restart replays mid-turn work,
regardless of lease age), dead-letters stale rows (`maxReplayAgeMs`, default
1 h), then replays the pending backlog in id order after all listeners are
registered (abort-aware, 5-minute cap, one replay attempt per event per
pass). Dispatch marks land via the host `onFinalize` hook; a follow-up
accepted into the host follow-up queue (`deferredToActiveRun`) is marked
dispatched — a host crash before the drain is the documented residual;
failures release the claim for the next start. Persistent dedupe (sender
pubkey prefix + local receive-day + timestamp + payload hash) collapses
sender retries and reconnect drains; answered commands are recorded key-only,
so a re-aired `!trace` never costs airtime twice. Terminal states blank
message bodies at rest (secure-delete + WAL truncate checkpoint). Pruning
runs at startup and hourly, complete rows only, looping until under the
30-day / 50 000-event budget. The store lives per db path for the process
lifetime and fails open (sticky `degraded` flag) — a store error never
blocks the live path. Digest-mode group traffic stays out of the store. Default ON — `durability.enabled: false` to opt out (delete
the .sqlite + sidecars for a full wipe). Degrades cleanly when `node:sqlite`
is unavailable (Node < 22.13). Honest limits in the README: a restart
mid-turn can duplicate a reply; a follow-up queued behind a busy session is
only as durable as the host process. Spec + adversarial review: issue #48
comments.

## 2026.10.14 — 2026-10-20

Inbound envelope migrated to the async Plugin SDK surface
(`resolveInboundSessionEnvelopeContextAsync` /
`createChannelInboundEnvelopeBuilderAsync`). The sync variants retire
2026-12-31 and are removed in the first January 2027 stable. No behavior
change — the #43 golden envelope tests pin byte-identical output. Host
floor raised to `>=2026.10.5` (the async APIs landed in 2026.10.5).
Closes #43.

## 2026.10.13 — 2026-10-20

OpenClaw 2026.10.5 compatibility, plus a test-hygiene overhaul: no test
may touch the operator's real OpenClaw state ever again.

Fixes

- **OpenClaw 2026.10.5 load failure.** Compatible with OpenClaw 2026.10.5: replaced the removed `runStoppablePassiveMonitor` with `runPassiveAccountLifecycle` from `openclaw/plugin-sdk/channel-outbound`, with the same explicit stop-callback semantics as the retired wrapper (verified against the installed 2026.10.5 runtime: the handle is passed through, the stop closure is awaited, the lifecycle resolves after it). Without this change the plugin fails to register at gateway boot on 2026.10.5.
- **Test suite no longer leaks into operator state.** The gateway exports `TMPDIR=~/.openclaw/tmp` to child processes, so the suite's `mkdtemp` calls and SDK state resolution had accumulated ~24,000 temp dirs (1.1 GB) inside the live state tree and registered 62 test agent databases in the real agent-database registry (both cleaned up by the operator before this release). Every test worker now redirects `OPENCLAW_STATE_DIR` and `TMPDIR` into a per-run root (`tests/setup.ts`, wired via vitest `setupFiles`) that is deleted in `afterAll`, pass or fail; a leak tripwire fails the file if anything lands in the inherited temp dir; a guard test (`src/test-isolation.guard.test.ts`) pins the redirects and the vitest state-dir override.

Compatibility

- **Host floor raised to OpenClaw ≥ 2026.10.1** (`peerDependencies.openclaw`, `openclaw.compat.pluginApi`, `openclaw.install.minHostVersion`): `channel-outbound` and `runPassiveAccountLifecycle` do not exist on 2026.5.26 (verified by packing that release). The build pin (`openclaw.build.openclawVersion`) and devDependency now track 2026.10.5.

Tooling-tests

- **SDK surface guard test** (`src/sdk-surface.test.ts`): self-maintaining; scans the shipped sources at test time and asserts every `openclaw/plugin-sdk/*` import exists as a real export of the installed host package.
- **Gateway lifecycle test** (`src/gateway.lifecycle.test.ts`): start resolves a handle with `stop()`; aborting the signal calls `stop()` exactly once; the lifecycle promise resolves after the stop.
- Suite: 432 tests across 29 files, all green on openclaw 2026.10.5. Operator proof after full runs: zero new temp dirs in the host `TMPDIR`, zero new agent-database registrations.

## 2026.10.12 — 2026-10-19

Guided onboarding: the setup wizard now probes the node before writing
anything and reads its identity back as evidence — with the one-client
rule taught as a first-class diagnosis.

Features

- Probe-before-write onboarding wizard. `openclaw onboard` (or re-running channel setup) now parses `host:port` suffixes and PROBES the candidate connection before any config is written. Failures get MeshCore-specific diagnoses instead of a bare error: the single-companion-slot rule is detected from both of its signatures (socket accepted then immediately dropped; connected but SelfInfo never arrives) and explained — disconnect the phone app or the other client first — alongside refused connections, VLAN-isolation timeouts, and the dead-battery lookalike (a battery-powered node that died while its TCP state lingers). Retry in place, or save-anyway for later troubleshooting.
- Node identity readback. A successful probe surfaces the node's identity in the wizard: node ID, name, hardware model, firmware version, and battery voltage.
- The airtime rule is now a setup screen: MeshCore groups are receive-only by code-level design, and onboarding says so explicitly. Group entries created during setup default to mention-gated (`requireMention: true`).
- Non-interactive setup: `--host` now parses `host:port` suffixes, the port is written explicitly (default 5000), and a new `--dm-policy` flag sets the DM access policy non-interactively.

Tooling-tests

- 427/427 tests. New suites pin host:port parsing, port defaulting, dmPolicy normalization, and every probe-diagnosis mapping (busy-slot both signatures, refused, timeout, generic).

Docs

- README quickstart notes the wizard probe and reminds operators to disconnect the companion app before onboarding (one-client rule).
- New companion skill on ClawHub (`@fintlp/meshcore-connect`): the verified onboarding path plus the trap guide (one-client rule, contact-list DM drop, dead battery), for agents asked "make my OpenClaw speak MeshCore".
- Example host IPs in docs and wizard placeholders are generic (192.168.1.10/.20), not any operator's node.

## 2026.10.11 — 2026-10-18

Same-day follow-up: repeater-ops commands, delivery-report auto-retry, the stale-socket fix, and DM hardening recipes. The changelog date is the true ship date.

Features

- Neighbours query, issue #35: new DM command !neighbours <node> asks a repeater-class contact which nodes it currently hears and replies with the edge list — pubkey prefix, last-heard age, SNR, and the contact name when the prefix resolves in the contact book. Airtime honesty: the query rides an on-air SendBinaryReq frame to the target node (meshcore.js getNeighbours is not a local query), so each call counts one packet against the sendRateLimit budget, and the command is DM-admission-gated and group-silent like !ping/!status. Targets that ignore the request fail soft with a timeout answer. Live verification against a real repeater is deferred to a maintenance window (blocked on node discovery, issue #24); all coverage here is mock-based.
- Remote status request, issue #34: new DM command !rstatus <node> pulls a remote node's status frame and replies with its stack/radio health — battery, tx queue depth, noise floor, RSSI, packet counters, total airtime, uptime, error events, SNR, duplicate counts. On air like the neighbours query (SendStatusReq frame, one packet against the sendRateLimit budget), DM-admission-gated and group-silent. The last_snr field is scaled from quarter-dB following the protocol convention used by every other SNR field; verify against live repeater firmware when one is reachable (issue #24). On-demand only, never scheduled.
- Path trace, issue #33: new DM command !trace <node> runs a MeshCore traceroute toward a contact and replies with the route the frame took — the hop list (1-byte path hashes, contact names when a hash byte resolves unambiguously in the contact book, per-hop SNR) plus the final-link SNR, or direct when no relay was involved. On air like the other two (SendTracePath frame plus forwarding airtime on every relay along the path, one packet against the sendRateLimit budget), DM-admission-gated and group-silent. The library leaves pathSnrs as raw quarter-dB bytes, so normalization (including negative-SNR int8 conversion) is pinned by known-answer tests built from realistic wire-frame bytes. Targets that never answer fail soft with a timeout. On-demand only, never scheduled.
- DM delivery-report auto-retry (issue #25), opt-in via channels.meshcore.sendRetry and disabled by default. When enabled, the send path awaits the node delivery report (the SendConfirmed push for the final frame's ack tag) for the firmware's own estimated ACK window, clamped to 0.5 to 30 seconds. No report in time is treated as definitive non-delivery and the message is retransmitted, bounded by maxAttempts (default 2, counting the initial send; hard cap 5) with a fixed backoffMs between attempts (default 30000). The backoff window doubles as a late-ACK guard: a tardy confirm cancels the retry so a late report never causes a duplicate send. Every attempt consumes sendRateLimit airtime budget like any other send, and a budget-refused retry stops whole. After the final attempt the send fails with a MeshcoreDeliveryFailedError so the caller learns the DM was not delivered. Sends whose final frame carries no ack tag stay fire-and-forget, because retrying blind would be timeout-ambiguous. With retry disabled (the default) the send path is unchanged.

Fixes

- Health-monitor false positives (issue #3). The monitor now forwards every received radio frame (the meshcore.js rx event — adverts, flood traffic, poll responses) as transport activity, so the gateway watchdog no longer restarts a healthy but quiet channel every ~35 minutes on a silent mesh. Forensics: 90.5% of 643 observed restarts landed on exactly 2100.000s — a watchdog artifact, never a socket failure. Unit test pins rx to lastTransportActivityAt.

Tests

- Retry on timeout report, no retry on success, pacing-waiter takeover in ack mode, attempt cap, fixed backoff schedule (injected clock), fail-closed non-matching ack tag, late-ACK guard, per-attempt rate-limit accounting, disabled-by-default parity, and no-ack-tag skip.

Docs

- Hardening recipes for mesh DM sessions (issue #9): README Security model point 6 plus a rewritten AGENT-SCOPING Layer 2 — per-sender tool denies via the gateway global tools.toolsBySender (channel:meshcore:nodeId keys) and a dedicated restricted mesh agent via multiAgent bindings, both copy-paste ready. Plugin-native per-DM policy remains blocked on the upstream core hook (openclaw/openclaw#176348).

## 2026.10.10 — 2026-10-18

Airtime protection and a responsible-disclosure policy.

Features

- Outbound flood guard. The send path now budgets airtime packets per rolling window (default 20 per 10 minutes per account) and refuses a message with a retry hint when the budget is exhausted — before the first frame is transmitted, never partially aired. Tune via channels.meshcore.sendRateLimit (maxSends / windowMs / enabled false to disable). Tests pin the cap, the whole-message refusal, per-account isolation, and window sliding.

Docs

- SECURITY.md: responsible-disclosure policy (private reporting via GitHub Security Advisories, scope, response expectations).

## 2026.10.9 — 2026-10-18

Install metadata pass — no code or behavior changes since 2026.10.8.

Docs / install metadata

- package.json gains keywords (openclaw, meshcore, lora, mesh, radio,
  off-grid and friends) and a homepage link for registry and search
  surfaces.
- install.defaultChoice flipped from npm to clawhub: the package is not
  published on npm, so an npm-preferred install path would fail. The
  documented install command was already the ClawHub one; now the
  metadata agrees. Twin of the same fix in openclaw-meshtastic v2026.10.21.
- README now cross-links the Meshtastic sibling plugin.

## 2026.10.8 — 2026-10-18

Docs-only release — no code or behavior changes since 2026.10.7.

- README reworked to be use-case-forward (issue #44): new opening with the plugin icon, a use-case tour (off-grid messaging assistant, emergency/backup channel, repeater-site monitor, field-expedition comms hub, festival/community bot), and a story-style lead-in to the quickstart with the two gotchas flagged up front. The safety-by-default section is unchanged — it is a selling point, not a caveat.
- New Compatibility and maintenance policy section in the README (issue #45): the tracked plugin-sdk surface with an audit one-liner, the deprecation-response precedent (inbound-envelope migration shipped in 2026.10.7, removal window ends 2026-12-31), the stable-tracking release rule (beta-only SDK surfaces are adopted only after they reach stable), the host-floor bump policy (floor is OpenClaw 2026.5.26 or newer; moves ship in a minor release with a changelog callout), and where breakage surfaces first. Cross-linked from docs/COMPATIBILITY.md.
- package.json description is now use-case-led. npm-shrinkwrap version fields re-synced (they had drifted behind at 2026.10.6).

## 2026.10.7 — 2026-10-17

**Fixes**

- **Connect-advert stale guard no longer defeated by snapshot rewrite** (#42):
  `writeNodeStatusSnapshot` now carries `lastAdvertAt`/`advertScope` forward
  from the previous snapshot when rebuilding from SelfInfo on a clean
  reconnect handshake. The monitor's `shouldSkipConnectAdvert` guard can
  again prove freshness, stopping zero-hop advert spam on every ~35-minute
  stale-socket reconnect.

**Refactors**

- **Migrated off deprecated `openclaw/plugin-sdk/inbound-envelope`** (#43):
  replaced the single `resolveInboundRouteEnvelopeBuilderWithRuntime` call
  with the explicit modern sequence — `resolveAgentRoute` for routing,
  `resolveInboundSessionEnvelopeContext` for session store path / previous
  timestamp / envelope options, and `createChannelInboundEnvelopeBuilder`
  for envelope formatting. The deprecated module is no longer imported
  anywhere in the plugin.

**Tooling / tests**

- **Connect-advert integration coverage** (#41): two monitor-level tests now
  simulate the real reconnect snapshot rewrite and assert the correct send
  (stale/absent `lastAdvertAt`) or skip (fresh `lastAdvertAt`) outcome.
- **Envelope golden-format tests** (#43): direct-DM and group envelope
  strings are pinned so the SDK migration cannot silently change the
  agent-visible message format and shift existing sessions/history.

## 2026.10.6 — 2026-10-15

**Features**

- **Ed25519 challenge-response verification machinery** (#31, cycle 3): the
  verifier half of the tier-3 challenge-response design —
  `verifyEd25519Signature` (length-guarded, **strict RFC 8032** verification
  with `zip215: false`, after adversarial review proved noble's cofactored
  default accepts small-order-key forgeries), canonical single-use
  challenges (domain separator + 16-byte nonce + timestamp + verifier-pubkey
  binding), and `verifyChallengeResponse` with a ±10 min freshness window.
  Proven by 16 known-answer/tamper/forgery tests and a maintenance-window
  self-test against the node's signing oracle. Intentionally not wired into
  the inbound DM path yet — no signing-capable peer exists today.

**Fixes**

- **Advert log lines now reach gateway.log** (#38): scheduler send/skip/fail
  lines were wired to the plugin child logger, which never reached
  gateway.log; they now route via console.*, and every send carries a
  trigger tag (`connect` / `interval` / `manual`) so scheduled sends are
  distinguishable from connect sends. Failure lines carry the trigger too.
- **V1 contact-book migration no longer writes a stale cross-account
  discovery summary** (#37): migration persisted with an accountId-less
  change event, producing a permanently stale `meshcore-discovery.json` on
  multi-account installs.
- **Pre-connect SelfInfo listener disposed on TCP-connect failure** (#22):
  the fetcher's early listener no longer leaks on discarded connections
  after refused or timed-out connects.
- **Discovery summary flushes on channel stop** (#37): pending throttled
  writes are flushed during cleanup instead of being lost to shutdown.
- **State files pretty-printed uniformly** (#37): contact book and identity
  bindings now match node-status and discovery-summary formatting.

**Tooling / tests**

- openclaw devDependency exact-pinned at 2026.10.1; @noble/curves added as an
  exact-pinned direct dependency (1.9.7).
- Test infrastructure: node-status path override is now reset *before* being
  set in the monitor and advert-scheduler test hooks, eliminating cross-test
  state leakage through the shared vitest-state file.
- Regression pins: console-routing spies for the advert log path (#38 M1),
  connect-failure listener-count test (#22), V1-migration stale-summary
  test (#37), connect-advert stale-guard unit tests (#37).

**Docs**

- USAGE.md: discovery-summary throttle semantics; advert send/skip/fail
  audit trail with trigger tags.

## 2026.10.5 — 2026-10-11

**Fixes**

- **OpenClaw 2026.10.1+ compatibility: migrated off removed SDK compat
  aliases.** `channel-lifecycle`, `channel-message`, and `infra-runtime` were
  retired in OpenClaw 2026.10.1 (October 1 SDK subpath window); the plugin
  failed to load on current stable. All four affected imports
  (`createAccountStatusSink`, `defineChannelMessageAdapter`,
  `createMessageReceiptFromOutboundResults`/`MessageReceipt`,
  `sanitizeForPlainText`) now come from the canonical
  `openclaw/plugin-sdk/channel-outbound`, which exports them on both pre- and
  post-2026.10 hosts — verified by exports-map resolution of all 27 SDK
  subpaths in the built artifact against openclaw@2026.10.1.

## 2026.10.4 — 2026-10-11

**Features**

- **Inbound SignedPlain identity hardening** (#31, cycle 2): the plugin now
  captures and classifies the 4-byte sender prefix on SignedPlain (txtType 2)
  DMs — `pubkey-first4` / `pubkey-last4` / `constant-unknown` / `varying` —
  and exposes an `identityBinding` verdict (`extended` / `prefix-only` /
  `mismatch`) plus trust provenance in the agent-visible message envelope
  (via `ChannelStructuredContext`). Per-account v2 identity store with
  automatic legacy v1 migration; lossy frames never poison the observation
  window. Groundwork for cryptographic sender consistency on mesh DMs.
- **Outbound SignedPlain support** (#40): new config-gated
  `outboundSignedPlain` (default **off**) sends DMs as txtType 2 and reserves
  4 bytes of chunk budget for the sender-prefix field. Live-proven capable
  (signed DM received on MeshOS); reliability across the air path is still
  being characterized — enable for testing, not production.

**Docs**

- Node signing oracle **live-proven** (CMD_DEVICE_SIGN: Ed25519 signature over
  a known message verified against the node pubkey; tamper control correctly
  fails) — README security model + AGENT-SCOPING tier-3 foundation note.
- Changelog-driven publish flow: this file now feeds `clawhub package
  publish --changelog` (docs/PUBLISHING.md).

## 2026.10.3 — 2026-10-09

**Features**

- **Passive node discovery** (#24): contact-book entries gain `source`
  (advert / contact-sync) and `discoveredAt`; new per-account
  `meshcore-discovery.json` summary as the agent-readable discovery surface.
  Zero airtime.
- **Scheduled self-adverts** (#36): opt-in `advertOnConnect`,
  `advertIntervalHours` (clamped ≥ 1 h), `advertScope` `zero-hop` (default) /
  `flood`; stale-guard skips connect adverts when the last one is fresh;
  every send logged and reflected in the node-status snapshot.
- **Plugin-level `!ping` / `!status`** (#29): answered directly by the plugin
  — no agent session — only for senders who pass normal DM admission;
  group channels stay silent. `commandRepliesEnabled` opt-out.
- **DM chunk splitting with `[n/N]` numbering** (#28): multi-chunk replies
  carry ordered prefixes, budgeted inside the wire limit.
- **Contact-book cap + eviction** (#27): `contactBookMaxEntries` (default
  500); eviction is advert-sourced only (oldest `lastAdvert`, then
  `discoveredAt`); contact-sync and legacy entries protected.

**Fixes**

- **#39 — chunk numbering now actually reaches the wire.** The OpenClaw host
  pre-chunked outbound text at `textChunkLimit`, so the plugin only ever saw
  single chunks and never prefixed them. The plugin now declares
  `chunker: null` (host passes full text) and self-chunks at a **hard 127-byte
  wire clamp** (`min(configured, 127)`); `textChunkLimit` remains on the
  adapter for host block-streaming sizing. Side effect defused: a configured
  limit above 127 made the companion firmware **kick the TCP session** on the
  oversized frame (documented in COMPATIBILITY.md).
- Per-account discovery summaries (multi-account installs no longer merge
  networks into one file).
- Advert sends: 5 s timeout + in-flight guard (no more listener leaks on
  stalled sends), informative error logs.
- Contact-book writes: atomic (tmp+rename), throttled; V1-migration
  `discoveredAt` edge fixed.
- Node-status snapshot gains `batteryMv`; `!status` reports from the
  snapshot only (never re-queries the node).

**Verification**: suite 242/242, incl. integration tests that drive the
registered outbound send path with multibyte (umlaut/CJK/emoji) payloads and
assert every frame ≤ 127 bytes with ordered `[n/N]` prefixes. Features
live-proven on hardware (EU868, fw 1.16-class).

## 2026.10.2 — 2026-10-08

- Catalog icon (stylized lobster with antenna radio waves).
- `npm-shrinkwrap.json` added: full transitive dependency tree pinned for
  installers.
- Documentation refresh (publishing runbook, server-inspector asymmetry
  note as #32).

## 2026.10.1 — 2026-10-08

First public release.

- Direct messages with `pairing` / `allowlist` / `open` access policies.
- Group / broadcast channels: receive-only by design (triple-enforced), with
  digest-mode monitoring to a log file.
- Advert-driven contact book: full pubkeys, names, GPS positions, outbound
  paths — persisted across restarts.
- Node-status snapshot: radio parameters, battery, device info, connection
  ops fields.
- Config-driven advertised-position admin (`advertLat`/`advertLon`) with
  drift auto-correct on connect.
- Multi-account: more than one node connection.
