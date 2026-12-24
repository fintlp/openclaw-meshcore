# A status panel on the wall

A small touch display can show how your radio is doing all day: stations heard, noise floor, channel load, the bot's airtime, history and open [radio warnings](RADIO-WARNINGS.md). It costs no airtime and no model calls.

![Overview screen with sample data](images/status-panel.png)

## Ready-made: mesh monitor station

[mesh-monitor-station](https://github.com/fintlp/mesh-monitor-station) is a separate project for a Raspberry Pi with a touch display. It shows this plugin and [openclaw-meshtastic](https://github.com/fintlp/openclaw-meshtastic) side by side, or one of them alone.

How it works:

1. Install it on the Raspberry Pi. The guide is in that repository.
2. The setup assistant on the display asks how to read your MeshCore node. Choose **Through OpenClaw**.
3. Pair it by chat. Write to your agent: "Install the skill @fintlp/mesh-station-connect and check if you can connect my mesh station." Then send it a photo of the page with the code, under **Mesh setup**, **OpenClaw**. The code is valid once, for five minutes. The [guide of the station](https://github.com/fintlp/mesh-monitor-station/blob/main/docs/OPENCLAW.md) also has the way with a terminal.

From then on, the computer that runs OpenClaw sends a few numbers to the display once a minute. The display cannot reach the gateway or a node that this plugin uses.

At first it gets only numbers, and the labels of your own `watchNodes` list. You can allow more, one by one, with a switch on the gateway and one at the display: messages of channels, the names of the stations, and a map of the stations around you. It never gets keys, node ids or your direct messages through OpenClaw.

**Do not choose "Network" or "USB cable" for a node that this plugin uses.** A node serves one connection at a time, so the display and the gateway would push each other off.

## What to switch on

The panel works without these settings, but the screens for them stay empty. Both are off by default:

| Setting | Shows on the panel |
| --- | --- |
| `stationHistoryDays` | noise and stations heard over 24 hours and 30 days |
| `radioAlerts` | open and past warnings, and the nodes you watch |

Ask your agent: "Turn on the station history and set up radio warnings."

## Build your own

The panel reads the method `meshcore.dashboard.snapshot` (read-only). The fields are described in [RADIO-WARNINGS.md](RADIO-WARNINGS.md#dashboard-report-and-your-own-status-panel) and [DASHBOARDS.md](DASHBOARDS.md). Three rules make a good panel:

- Ask once a minute at most, on the gateway computer, and send the panel only the numbers it shows. Do not put gateway access on the display.
- Show how old the data is. Old numbers that look fresh are worse than none.
- Show names from the mesh as plain text, never as HTML.
