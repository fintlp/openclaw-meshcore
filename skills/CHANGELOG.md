# Skills changelog

Skills in this folder are published to ClawHub separately from the plugin, with their own semantic versions. They are not part of the plugin package. The publish flow is in docs/PUBLISHING.md, section "Publishing the skills". Keep each section plain: its text is the `--changelog` for the ClawHub release.

## Unreleased

- Security: channel summaries are written by a model call without tools (plugin versions after 2026.12.16) and go to a chat only. The email option is gone, because one run would read strangers' messages and could send mail.

## meshcore-connect 1.7.2 - 2027-01-02

- New suggestion: a touch display on the wall with the separate project Mesh Monitor Station, connected by the skill mesh-station-connect.
- New topic: radio.

## meshcore-connect 1.7.1 - 2027-01-01

- Clearer about going off-grid: messages travel by radio with no internet needed on the way, and with a local AI model the whole loop runs off-grid.
- The backup use for an internet outage now names the local AI model that it needs.

## meshcore-connect 1.7.0 - 2026-12-31

- New: radio warnings (plugin 2026.12.16 and newer). The skill explains the optional messages about noise, reception, quiet nodes and low batteries, that they are off by default, and what to do before going back to an older plugin version.
- New example asks: "Warn me when reception gets worse" and "Tell me when my hilltop node goes quiet".
- With askBattery the plugin can ask the user's own remote nodes for their battery once a day. This uses airtime and needs its own yes.

## meshcore-connect 1.6.0 - 2026-12-23

- New: station history (plugin 2026.12.14 and newer). The skill explains the optional record that shows how the mesh changes over days and weeks, how to switch it on after asking the user, what it stores (numbers only) and what to do before going back to an older plugin version.
- New example asks for trends: "Do we hear more stations than last month?" and "Since when is the noise worse?"
- Compatibility: use plugin 2026.12.14 or newer for openclaw message send. The command needs a running gateway.

## meshcore-connect 1.5.0 - 2026-12-20

- Rewritten opening: the skill now shows what the plugin can do once it runs, not only how to connect. New example asks (daily summary, keyword alerts, stations heard, batteries, channel load, map and report) and a "What the user gets" overview: chat by radio, summaries, alerts, station stats, dashboard and report with charts, offline map, access tiers, and the safe defaults.
- New description: "Put your OpenClaw agent on MeshCore. Chat by radio, daily mesh summaries, keyword alerts, station stats, maps."
- "Suggest a use" lists the briefing, alerts, mesh questions and dashboard, report and map next to the existing uses.
- Node map: send a screenshot (PNG) or PDF of the map. OpenClaw does not send .html files as chat attachments.
- Says that the bundled meshcore-operate skill answers these questions once the plugin is installed.

## meshcore-connect 1.4.0 - 2026-12-20

- Node map: with plugin 2026.12.10 or newer, points to the offline station map in the bundled operate skill and the docs/DASHBOARDS.md guide.
- Access tiers: before a use that lets other people in, points to the operate skill's recipe for a guest agent without tools (plugin 2026.12.10 and newer).
- Says that hidden characters are removed from mesh text from plugin 2026.12.10, and that the agent's tool policy is still needed.
- Version notes that said "after 2026.12.3" now name 2026.12.4. Publish together with plugin 2026.12.10.

## meshcore-connect 1.3.0 - 2026-12-18

- Day-2 help: from plugin 2026.12.9 the bundled meshcore-operate skill loads on its own when the owner asks about the MeshCore channel (use cases, station dashboard, status), still owner-only for changes and never for mesh-originated requests. Names the agent tool policy (docs/AGENT-SCOPING.md) as the real guard for mesh sessions. Publish together with plugin 2026.12.9.

## meshcore-connect 1.2.0 - 2026-12-16

- New section "Channel monitor and station stats" for plugin 2026.12.8 and newer: summaries and keyword alerts to the owner's own chat, /meshcore_log_clear, read-only station statistics, and where the bundled operate skill takes over. Publish together with plugin 2026.12.8.

## meshcore-connect 1.1.2 - 2026-12-13

- Task-first description: "Send and receive MeshCore LoRa messages from your OpenClaw agent".
- The "Which mesh?" note names Meshtastic's TCP port 4403 only; 4433 is not a port stock Meshtastic firmware uses.
- Flood guards rewritten for the airtime budget in plugin 2026.12.4 and newer: 9% of a rolling hour on air, a DM packet limit derived from it (34 per 10 minutes on the EU narrow preset), and agent turns that follow the same limits. Loosening any of it is called a security change.
- New "Changing settings later" section: explain, show the current value, back up, confirm risky changes, apply one change, verify, undo. Points at /meshcore-operate for the full settings table.

## meshcore-connect 1.1.1 - 2026-12-07

- New compatibility note: use plugin 2026.12.3 or newer before running `openclaw channels status --probe` on a live gateway; older versions can knock the running channel off the node.
- Points owners at the bundled `/meshcore-operate` command (`/meshcore_operate` on Telegram) for day-2 help.

## meshcore-connect 1.1.0 - 2026-12-07

- Minimum OpenClaw corrected to 2026.10.5 (the live 1.0.4 still said 2026.10.1).
- New: OpenClaw 2026.12.x needs plugin 2026.12.1 or newer, and an "Already installed? Update" section (stop the gateway, update, start, probe).
- New: "Which mesh?" pointer to meshtastic-connect, and a short "What the user gets" section.
- Node map: local file first; the geojson.io link only on explicit owner request, with the full privacy warning (same rule as meshtastic-connect 1.0.4).
- Pairing approval commands, both flood guard layers with their numbers, and a pointer to docs/AGENT-SCOPING.md before suggesting a use.
- Troubleshooting corrected: live identity refusals show in the channel log; dm-identity-* dead-letters apply to queued DMs re-checked after a restart.
- GitHub is the source again: the 1.0.4 text that was only on ClawHub (the budgeted `!ping` exception, digest log path, host slash commands disabled) is merged back.
- Shorter description (under 160 characters) and a homepage link.
- Every reference to a repo file is now a full GitHub link. ClawHub's skill card for 1.0.4 marked the review as partial because of unresolved references.

## meshcore-connect 1.0.4 - 2026-11-16

Published from a working copy that was never committed (checked 2026-12-06 against every commit on all branches; meshtastic-connect 1.0.4 matches commit 4c79eb8). Native DM commands default-deny since plugin 2026.11.1, with the budgeted `!ping` exception; repeater-monitor recipe updated; self-test points at dm-identity dead-letters.

## Earlier

1.0.0 to 1.0.3 (2026-10-18 to 2026-10-21): first release as the ClawHub onboarding skill, OpenClaw 2026.10.5 compatibility note, use-case recipes.
