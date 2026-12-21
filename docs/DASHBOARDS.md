# Dashboards, reports and station maps

Your agent can show you what the MeshCore gateway sees in three ways. All three
only read local state: nothing is sent on air and no setting changes.

| What | Where it shows | Ask for example | Holds |
| --- | --- | --- | --- |
| Live dashboard | Control UI and the OpenClaw apps (pinned widget) | "Show me a dashboard of the stations" | Current state plus group-log history. No positions, keys or message text |
| Station report | Any chat or email, as an image (PNG) or PDF | "Send me a station report on Telegram" | Same as the dashboard, as one static file |
| Station map | Any chat, as an image (PNG) or PDF | "Draw me a map of the stations" | Names, distances, bearings and positions. Owner only |

The bundled operate skill (`meshcore-operate`) knows all three. It loads when you, the
owner, ask about the channel, or with `/meshcore-operate` (`/meshcore_operate` on Telegram).
It refuses requests that come in over the mesh.

![Station report, light theme](images/report-sample.png)

## Live dashboard

The skill pins `bundled-skills/meshcore-operate/dashboard-widget.html` with
`show_widget` and grants it one read-only gateway method,
`meshcore.dashboard.snapshot` (scope `operator.read`). The widget refreshes every
60 seconds without a model turn. You approve the feed once. A pinned
dashboard keeps the widget code it was pinned with, so after a plugin update ask
the agent to pin it again to get the new version.

```sh
openclaw gateway call meshcore.dashboard.snapshot --params '{"hours":24}'
```

The answer is JSON: per account the own node, stations heard in 1 h and 24 h,
the bot's airtime budget, group messages per hour (from the group log, up to
168 h), the most active senders and the 50 most recently heard stations, plus
`credit` for the footer line. Parameters: `hours` (1 to 168, default 72) and
`accountId`.

## Station report

```sh
openclaw gateway call meshcore.dashboard.report --params '{"hours":72}'
```

This writes `<state dir>/reports/meshcore-report.html` (mode 0600, replaced each
time) and answers with its `path`. The file is self-contained: inline CSS and
SVG, no scripts, no external resources, a Content-Security-Policy of
`default-src 'none'`, about 15 to 40 KB. OpenClaw does not send `.html` files as
chat attachments, so the agent opens the file with the browser tool and sends a
full-page screenshot (PNG), or a PDF if you prefer a document. Named accounts get
`meshcore-report.<accountId>.html`.

## Station map

```sh
python3 <plugin dir>/bundled-skills/meshcore-operate/station-map.py
```

Options: `--account <id>`, `--range <km>` (map radius; default fits most
recent stations), `--stale-days <n>` (default 7), `--rows <n>` (table rows,
default 40), `--title <text>`, `--out <file>`, `--no-footer`,
`--center LAT,LON` (centre for this map only), `--set-center LAT,LON` (save a
centre), `--clear-center` (delete it).

The centre is your gateway's own position from its node status (its GPS or the
advertised position). If the gateway reports no position, the map uses a centre
you saved with `--set-center`. Without either it falls back to the middle of all
contacts, says so on the map, and prints a hint; the skill then asks you once
for a centre. A saved centre stays in `<state dir>/meshcore-map-centre.json`
(mode 0600, named accounts `meshcore-map-centre.<accountId>.json`) and is
never sent on air. Decimal degrees, for example `51.5007,-0.1246`.

It reads the contact book (`meshcore-advert-contacts.json`) and the node status (`meshcore-node-status.json`, named accounts `meshcore-node-status.<accountId>.json`) for the gateway position and writes `<state dir>/reports/meshcore-map.html` (mode
0600). The map is relative: your gateway in the centre, north up, distance
rings and bearings, colour by last heard, a ring for direct (0 hop) contacts, far stations as arrows on
the edge ring, and a table sorted by distance. No map tiles, no scripts, no
network, no extra Python modules. It prints a one-line summary for the chat.

![Station map, dark theme](images/map-sample.png)

The map shows other people's positions and your own. The skill makes it only
on your explicit request, sends it only to you, and never answers a mesh DM
with it. For an interactive web map, ask for a geojson.io link instead
(docs/USE-CASES.md, recipe 7; `docs/recipes/meshcore-map.py` also writes a Leaflet page); read its privacy note first.

## Look and footer

Report, widget and map share one look: monospace readouts, thin rules, square
bars, one accent colour, light and dark themes, readable on a phone. The skill
asks the agent to use the same look for other graphics it draws for you.

Each ends with one small line, "Generated with openclaw-meshcore v&lt;version&gt; for
OpenClaw by fintlp", linking this repository. It holds no data about your mesh.
To leave it out:

```sh
openclaw config set channels.meshcore.reportFooter false --strict-json
```

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| "unknown method meshcore.dashboard.snapshot" | Plugin older than 2026.12.9, or not loaded | Update the plugin; check `openclaw plugins list` |
| The widget shows "Could not read the feed" | The feed grant was declined | Ask the agent to pin the dashboard again and approve the feed |
| The report history chart says the group log is off | Channel monitoring is off (`groupPolicy` "disabled") | Current state still shows; history needs the group log (docs/GROUP-LOG.md) |
| You get a text overview instead of an image | The browser tool is off or does not open local files | Turn on the browser tool, or open the file on the gateway machine (the agent tells you the path) |
| There is no `station-map.py`, or reports have the old look | Plugin older than 2026.12.10 | Update the plugin |
| Distances look too long, and the map says "centred on the median station" | The gateway reports no position (no GPS, no advertised position) | Give the agent a centre, or run with `--set-center LAT,LON` once |
| The map has no stations | No station has shared a position yet, or the wrong `--account` | Check the summary line; positions come from adverts that carry a position; the gateway position comes from its own advert (`advertLat`/`advertLon`) |
