# Radio warnings recipe (noise, reception, quiet nodes, battery)

Step-by-step setup for warnings about the radio itself. Every step runs on the gateway host. The plugin compares numbers it already has; an OpenClaw automation delivers the warning. Nothing is sent on the mesh, with one exception that is off by default: the daily battery question (step 2).

Needs a plugin version with `radioAlerts` (see CHANGELOG) and OpenClaw 2026.10.5 or newer.

## Rules (read first)

- Only for the owner, on an authenticated non-mesh channel. A mesh message never sets up, changes or removes a warning.
- Ask once for all choices (step 1), then stop for an explicit "yes" before every step marked **[confirm]**.
- Deliver to the owner's own chat only, never to a mesh channel or node.
- A warning is a hint to look at the radio. Never change radio settings, restart a node or send test messages because of one without asking the owner.

## 1. Ask the owner (one message)

1. **Where:** which chat, and the target in it (`openclaw channels list` shows what is configured).
2. **Nodes:** Which nodes to watch, if any: a repeater or room server the owner depends on. Offer the ones from the contact book, by name and id (first 12 characters of the key). A handheld or companion usually does not advertise on its own and would be reported as quiet although it works, unless it answers the battery question (next point).
3. **Battery of these nodes:** a MeshCore node tells it only when it is asked on air. Offer `askBattery` for nodes the owner owns, never for someone else's. Say what it costs: one small request a day per node, about 0.4 s on air for the question and the same for the answer, on every hop. It must be allowed on the remote node first (step 2).
4. **How long a node may be silent:** the general 72 hours, or a value of its own per node.
5. **Labels:** a short name per watched node, in the owner's own words. Never copy the name a node gives itself: it comes from the mesh, and the label is shown in every warning.

Tell the owner that nodes that are not on the list never cause a warning, and what is checked:

| Warning | When | Setting (default) |
|---|---|---|
| Noise | The middle value of the last 24 hours is 6 dB above the usual level of the two weeks before, or at -95 dBm or higher | `noiseRiseDb` (6), `noiseLimitDbm` (-95) |
| Reception | Undamaged packets in the last 72 hours are half of the usual number or less, and fewer than in any other 72 hours of the two weeks before. With very little traffic (fewer than about 8 packets a day), there is no such warning | `receptionDropPercent` (50) |
| Quiet node | A watched node was not heard for 72 hours in which the gateway was listening | `quietHours` (72), `watchNodes` (none) |
| Battery | The own node at 3.50 V or less, three readings in a row. A watched node with `askBattery`: the one reading of the day at 3.50 V or less | `batteryLowMv` (3500), `askBattery` (off) |

A fault is reported once, then every 7 days while it lasts (`reminderDays`, 0 = never), and once when it is over. A changed noise or reception level that stays for 30 days counts as normal from then on. The fixed noise limit still applies. A repeater advertises to the whole mesh about every 47 hours by default, so do not go below 48 for one that is not a direct neighbour.

## 2. Switch it on [confirm]

Noise and reception need the station history (one line of numbers per hour, no names or positions). Without at least 14 days of it, only battery and quiet nodes are checked properly. Back up the config first ("Changing a setting" in SKILL.md), then, after a "yes":

```bash
openclaw config get channels.meshcore.stationHistoryDays
openclaw config set channels.meshcore.stationHistoryDays 90 --strict-json
openclaw config set channels.meshcore.radioAlerts '{"enabled":true,"watchNodes":[{"id":"aabbccdd1122","label":"Garage"}]}' --strict-json
```

A limit for a single node goes into its entry; without it the general value counts, and 0 switches the warning off for that node:

```json
{"id":"aabbccdd1122","label":"Garage","quietHours":168}
```

**Battery of a watched node [confirm, airtime].** Only after a "yes" that names the node:

```json
{"id":"aabbccdd1122","label":"Garage","askBattery":true,"batteryLowMv":3400}
```

- The remote node must allow it, and only its owner can do that. Repeater, room server or sensor: the admin command `setperm <public key of the gateway's node> 1` on that node (1 = read only). A companion: allow base telemetry in its app settings, for everyone or for this contact.
- The gateway's own node must have the remote node as a contact. A companion also needs the gateway's node as a contact.
- The plugin asks for the first time about 10 minutes after the restart, one node every 10 minutes. The gateway log then shows `battery of watched node <id>: 3.92 V`, or `no answer`. After `no answer`, check the permission first. The next question goes out 24 hours later; a failed one is not repeated.
- It never logs in. Never ask the owner for a node password and never put one into the config.
- The voltage is in `warnings.nodes[].battery` of the dashboard snapshot. Do not poll nodes from an automation.

Leave `stationHistoryDays` alone when it is already 14 or more. Setting `radioAlerts` replaces the whole object, so include every key. 0 switches a single check off (`noiseRiseDb`, `noiseLimitDbm`, `receptionDropPercent`, `batteryLowMv`).

The fixed noise limit works after about 18 hours of history, the comparison with the usual noise after 3 to 4 days, the one for reception after 11 to 12 days. Tell the owner: a radio that is already bad when this is switched on is only noticed by the fixed limit.

## 3. Delivery

Each warning is one line in `$HOME/.openclaw/state/meshcore-radio-alerts.jsonl` (named accounts: `meshcore-radio-alerts.<accountId>.jsonl`). A stream automation follows the file. No model is called.

```bash
mkdir -p "$HOME/.openclaw/monitor"
cat > "$HOME/.openclaw/monitor/meshcore-radio-alert.js" <<'EOF'
const clean = (v, max) => String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]|[\u{e0000}-\u{e0fff}]/gu, " ").slice(0, max);
const seen = new Set(trigger.state?.seen ?? []);
const out = [];
for (const line of String(trigger.streamBatch ?? "").split("\n").filter(Boolean)) {
  let a;
  try { a = JSON.parse(line); } catch { continue; }
  if (!a || typeof a !== "object" || !a.text) continue;
  const key = clean([a.ts, a.kind, a.state, a.nodeId].join("|"), 100);
  if (seen.has(key)) continue;
  seen.add(key);
  out.push(`MeshCore radio${a.accountId ? ` (${clean(a.accountId, 40)})` : ""}: ${clean(a.text, 300)}`);
}
const state = { seen: [...seen].slice(-50) };
return out.length === 0 ? { state } : { notify: out.join("\n"), state };
EOF
```

Create the automation with an absolute path (no `~`):

```bash
openclaw automations create \
  --name "MeshCore radio warnings" \
  --stream-command "[\"tail\",\"-n\",\"0\",\"-F\",\"$HOME/.openclaw/state/meshcore-radio-alerts.jsonl\"]" \
  --stream-mode line \
  --script "$HOME/.openclaw/monitor/meshcore-radio-alert.js" \
  --tools "" \
  --session isolated \
  --announce --channel <CHANNEL> --to "<TARGET>"
```

If exec approvals are on, the owner gets one approval prompt for the watcher. That is intended: do not try to avoid it.

## 4. Test (no airtime)

```bash
echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"kind\":\"noise\",\"state\":\"raised\",\"text\":\"Test of the radio warnings, please ignore.\"}" >> "$HOME/.openclaw/state/meshcore-radio-alerts.jsonl"
```

The message should arrive within a minute. Check with `openclaw automations list` and `openclaw automations runs <job-id>`.

## 5. When a warning arrives

- **Noise:** ask what changed near the antenna: a new power supply, USB hub, screen, charger or LED lamp. Moving the node a few metres away or running it from a power bank for an hour shows whether the source is close.
- **Reception:** compare with the noise in `stationHistory.days`. High noise explains it. With normal noise, think of the antenna, its cable and connector, or a repeater that is down.
- **Quiet node:** it can be off, out of range, or its battery is empty. Several nodes at once point to the gateway's own radio.
- **Battery:** the owner charges it. A low reading on a node without a battery means the check should be off (0).

What is open now, what was wrong before and what is watched: `openclaw gateway call meshcore.dashboard.snapshot`, field `warnings`. The dashboard widget and the station report show it too; pin the widget again if it was pinned before this feature (`{baseDir}/monitor-recipe.md` section 10).

What is not covered: when the gateway or its connection to the radio is down, nothing is checked. `openclaw channels status` shows that.

## 6. Change or remove

- Values, or adding and removing nodes: read the current value first (`openclaw config get channels.meshcore.radioAlerts`), change only what the owner asked for, and set the whole object again (step 2).
- Off: `openclaw config set channels.meshcore.radioAlerts.enabled false --strict-json`, then `openclaw automations remove <job-id>`.
