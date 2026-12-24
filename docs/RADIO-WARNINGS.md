# Radio warnings

Your agent's chat gets a message when the MeshCore radio gets worse: more noise, fewer packets, a node of yours that went silent, or a low battery. So a fault does not stay unnoticed for days.

- **Off by default.** Nothing is watched until you switch it on.
- **No airtime by default.** The plugin compares numbers it already has and changes no radio setting. Only if you switch on `askBattery` for a node of yours does it send something: one small question a day.
- **Only what you chose.** Nodes that are not on your list never cause a warning, so a stranger's empty battery stays silent.

The easy way: ask your agent, for example "warn me when reception gets worse" or "tell me when my hilltop node goes quiet". The operate skill (`meshcore-operate`) asks which nodes and which chat, sets everything up after your "yes", and sends a test message. The rest of this page is for doing it by hand and for the details.

## What it watches

| Warning | Default | About |
|---|---|---|
| Noise | middle value of the last 24 hours 6 dB above usual, or at -95 dBm or higher | the gateway's own radio |
| Reception | undamaged packets of the last 72 hours at half of usual or less | the gateway's own radio |
| Quiet node | not heard for 72 hours | each node on your list |
| Battery | 3.50 V or less | the gateway's own radio, and nodes on your list with `askBattery` |

You get one message when a fault starts, one if the noise gets much worse, a reminder every 7 days while it lasts, and an all-clear.

## Switch it on

In `channels.meshcore` of the OpenClaw config:

```json
"stationHistoryDays": 90,
"radioAlerts": {
  "enabled": true,
  "watchNodes": [
    { "id": "aabbccdd1122", "label": "Hilltop" },
    { "id": "112233445566", "label": "Garden", "quietHours": 168, "askBattery": true }
  ]
}
```

`Hilltop` uses the general limit of 72 hours. `Garden` may be silent for a week and is asked for its battery once a day.

Noise and reception need `stationHistoryDays` of 14 or more; quiet nodes and batteries work without it. To get the warnings in a chat, an OpenClaw automation has to forward them: see "Delivery" below.

### General settings

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | `false` | switches all radio warnings on |
| `noiseRiseDb` | `6` | warn when the noise floor is this many dB above its usual level. `0` = off |
| `noiseLimitDbm` | `-95` | warn when the noise floor is at or above this level, whatever is usual. `0` = off |
| `receptionDropPercent` | `50` | warn when this share of the usual number of undamaged packets is missing. `0` = off |
| `batteryLowMv` | `3500` | warn at or below this voltage (millivolts): the gateway's own node after three readings in a row, a node with `askBattery` after one. `0` = off |
| `quietHours` | `72` | general value for watched nodes: warn after this many hours of silence. `0` = off |
| `watchNodes` | `[]` | your list of up to 50 nodes, see below |
| `reminderDays` | `7` | repeat a warning that is still open after this many days. `0` = no reminder |

### Settings per node

Each entry in `watchNodes`:

| Setting | Default | Meaning |
|---|---|---|
| `id` | required | the public key, or at least its first 12 characters |
| `label` | none | your own name for the node, up to 32 characters. Shown in every warning |
| `quietHours` | the general value | quiet warning for this node after this many hours. `0` = no quiet warning for it |
| `askBattery` | `false` | ask this node for its battery once a day. **Uses airtime**, see below |
| `batteryLowMv` | the general value | battery warning for this node at or below this voltage. `0` = no battery warning for it |

Common choices:

- **A remote node you own:** put it on the list. You hear about everything the plugin can see.
- **A node that advertises rarely:** give it a higher `quietHours`.
- **Only the gateway's own radio:** leave `watchNodes` empty.
- **Everyone else:** leave them off the list.

## What a remote node can tell

A MeshCore node sends no battery level by itself. Its advert holds its name, type and maybe its position, nothing about its health. So the plugin can only tell whether it still advertises, unless you let it ask.

A node counts as heard when it sends a new advert. Adverts are signed, so nobody else can fake them. Repeaters advertise to the whole mesh every 47 hours by default, so keep `quietHours` above that unless the node is a direct neighbour. Handhelds and companions usually do not advertise on their own. They are suited for `watchNodes` only with `askBattery`, because an answer counts as heard, too.

The gateway's own node is asked over the local connection, not on air.

### Battery of a remote node

With `askBattery` the plugin asks this node once a day for its battery voltage. Use it for your own nodes only.

**Cost.** One small packet for the question and one for the answer, each about 0.4 s on air with the EU narrow settings, and again on every hop between the nodes. The question counts in the send limit and the [airtime budget](../README.md) as a full-size message. When the budget is used up, it waits. A question without an answer is not repeated until the next day, and a restart of the gateway does not ask again. When the route to a node is not known, the question goes through the whole mesh, like any message to it.

**The remote node must allow it.** The plugin never logs in and has no password setting.

- **Repeater, room server or sensor:** put the gateway's node on its access list, once, with this command on the remote node (serial console, or as admin in the app): `setperm <public key of the gateway's node> 1`. The 1 means read only. It is kept over a restart.
- **Companion:** allow base telemetry in the settings of its app, for everyone or for the contact of your gateway.
- In both cases the gateway's node needs the remote node in its contact list. A companion also needs the gateway's node in its own.

**Check it.** The first question goes out about 10 minutes after the start, then one node every 10 minutes. The gateway log shows `battery of watched node aabbccdd1122: 3.92 V` or `no answer`. No answer usually means that the permission is missing or the node is out of range.

The plugin asks for the voltage only, not for a position or other sensors. Some boards add their temperature; it is ignored. A value older than three days is no longer used. The last question and answer are in `~/.openclaw/state/meshcore-remote-battery.json` (mode 0600).

## Delivery

Each warning, reminder and all-clear is one line in `~/.openclaw/state/meshcore-radio-alerts.jsonl` (mode 0600, named accounts `meshcore-radio-alerts.<accountId>.jsonl`). The plugin itself sends no message. An OpenClaw automation follows the file and forwards each line to your chat, without calling a model. The steps are in `bundled-skills/meshcore-operate/radio-warnings-recipe.md`; your agent can do them for you.

A line holds numbers, node ids from your own list and your own labels. It never holds a node name or other text from the mesh.

## Dashboard, report and your own status panel

While the warnings are on, the [live dashboard and the station report](DASHBOARDS.md) show the open ones, the latest past ones and the noise floor over time. A dashboard that is already pinned keeps its old code: ask your agent to pin it again after an update.

For a small screen on the wall there is a ready-made project, see [STATUS-PANEL.md](STATUS-PANEL.md). For a panel of your own, read the same data (read-only, scope `operator.read`):

```bash
openclaw gateway call meshcore.dashboard.snapshot --params '{"hours": 24}'
```

Per account it holds, next to the fields in [DASHBOARDS.md](DASHBOARDS.md):

```json
"link": { "connected": true, "since": "2026-01-10T08:00:00.000Z", "restarts": 0 },
"history": { "days": 90, "rows": [{ "ts": "2026-01-10T12:00:00.000Z", "gauges": { "noiseFloorDbm": -90, "heard1h": 7 } }] },
"warnings": {
  "enabled": true,
  "checkedAt": "2026-01-10T12:20:00.000Z",
  "checks": { "noise": "warning", "reception": "ok" },
  "nodes": [{ "id": "aabbccdd1122", "name": "Hilltop", "silentHours": 2, "quietHours": 72 }],
  "open": [{
    "id": "noise@2026-01-09T20:10:00.000Z", "kind": "noise", "since": "2026-01-09T20:10:00.000Z",
    "value": -90, "limit": -104, "unit": "dBm", "text": "Noise floor -90 dBm, usual -110 dBm"
  }],
  "past": []
}
```

- `history.rows`: the hourly lines inside `hours`, oldest first. `days` is 0 while the station history is off.
- `checks`: `off`, `waiting` (not enough history yet), `low-traffic` (too few packets to judge, reception only), `ok` or `warning`.
- `nodes`: your list with the limits in use. `silentHours` counts only while the gateway was listening. A node with `askBattery` also has `battery`, `batteryLow` and `unit` (`mV`) once it has answered.
- `open` and `past`: newest first, at most 20 past ones. `kind` is `noise`, `reception`, `quiet` or `battery`. A warning about a watched node has `node` with `id` and your label as `name`. A past one has `until`, and shows its worst value. `text` is one plain line to show as it is.
- `checkedAt`: checks run every 10 minutes, but not while the link to the radio is down. When it is older than 30 minutes, mark the block as out of date.
- `link.restarts` never goes back to 0 and also counts gateway restarts. `link` is missing until the first connection.

Node names in other parts of the answer come from the mesh. Show them as plain text, never as HTML.

## How it judges

- **Usual level:** the two weeks before. Whole days are compared, so day and night do not matter. A sudden rise of the noise is reported after about 12 to 24 hours, a sudden drop in reception after 1.5 to 3 days.
- **Start:** the comparison needs 3 to 4 days of history for noise and 11 to 12 days for reception. **It cannot know that a radio was already bad when you switched it on.** That is what `noiseLimitDbm` is for: it works after about 18 hours. A quiet site has around -110 dBm or less.
- **Reception:** traffic differs a lot from day to day. The last 72 hours must therefore also be poorer than any other 72 hours of the two weeks before. If traffic on your mesh swings strongly, expect a false warning now and then. Below about 8 packets a day, reception is not judged; the noise check still works there.
- **Lasting change:** while a warning is open, the level from before it stays the yardstick. A changed level that lasts 30 days counts as normal from then on. The fixed noise limit still applies.
- **Silence** counts only while the gateway is listening, so an outage at home does not make every node look dead.

## Limits

- Nothing is checked while the gateway or its link to the radio is down. `openclaw channels status` shows that.
- A warning is a hint to look at the radio, not a diagnosis.

## What to do when a warning comes

- **Noise:** what changed near the antenna? A new power supply, USB hub, screen, charger or LED lamp is a common cause. Move the radio a few metres away, or run it from a power bank for an hour.
- **Reception:** look at the noise first, high noise explains it. With normal noise, check the antenna, its cable and connector, and whether a repeater is down.
- **Quiet node:** it is off, out of range, or its battery is empty. Several at once point to the gateway's own radio.
- **Battery:** charge it.

## Switch it off

```bash
openclaw config set channels.meshcore.radioAlerts.enabled false --strict-json
```

Then remove the automation with `openclaw automations remove <job-id>`.
