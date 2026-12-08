# Radio test runbook (openclaw-meshcore)

This harness checks the plugin on real radios before a release. A test peer
(one of your own MeshCore companion nodes) sends short DMs to the gateway's
radio. The harness then reads the answer on air, through the peer's radio, and
in gateway.log, read-only.

The same harness, with Meshtastic cases, lives in openclaw-meshtastic under
`radio-tests/`. Run one suite at a time.

## What it does and what it never does

It does:

- talk to the test peer only (TCP 5000 or USB serial), with the same
  `@liamcottle/meshcore.js` the plugin uses
- send DMs from the peer to the gateway radio's public key, nothing else
- read gateway.log and the plugin's airtime ledger, read-only
- write its own files under `~/openclaw-radio-tests/` (report, peer airtime
  ledger, replay ledger)

It never:

- opens the gateway's own radio. A MeshCore node serves one companion client
  at a time, so a second client would push the gateway off its node. The peer
  address is checked against the gateway radio addresses before connecting,
  and the peer's public key against the gateway's right after
- touches port 18789, starts a gateway, edits config, state or LaunchAgents
- writes to a group channel, or sends to any node other than the gateway radio
- floods more than once. A DM to a node without a known path is flood-routed
  through any repeater in range. The first DM of a fresh pair usually floods
  once, and its reply teaches both nodes the direct path. `maxFloodSends`
  (default 1) caps this, and the run stops instead of flooding again
- sends more than 60 s of peer airtime per run or 120 s per hour (3.3 % of the
  EU868 10 % sub-band). A send that would pass a cap is refused before it
  reaches the radio, and the run stops
- keeps going when the gateway looks unwell. Between cases it stops on an
  uncaught-exception or crash line in gateway.log, or a changed gateway
  process id

Every case that needs the agent costs one normal agent turn.

## Hardware

| Role | Node | Connection |
| --- | --- | --- |
| Gateway radio (never opened by the harness) | your gateway node, for example 192.0.2.20 | TCP 5000, used by the gateway |
| Test peer | one of your own MeshCore nodes with companion firmware | WiFi companion (TCP 5000) or USB companion (serial) |

The test peer needs:

- the same radio settings as the gateway radio (EU narrow, in 869.4 to 869.65
  MHz). Preflight refuses anything outside that sub-band
- the gateway radio in its contacts. Let both nodes advert once, or add the
  contact in the MeshCore app
- no phone app connected while tests run
- to be paired with the gateway once (see below)

## One-time setup on the gateway host

Run these as the macOS or Linux user that runs the OpenClaw gateway. The clone has its own node_modules and does not
touch the global OpenClaw install.

```
mkdir -p ~/openclaw-radio-tests
```

```
cd ~/openclaw-radio-tests
```

```
git clone https://github.com/fintlp/openclaw-meshcore.git
```

```
cd ~/openclaw-radio-tests/openclaw-meshcore
```

```
npm ci
```

```
cp radio-tests/meshcore.config.example.json ~/openclaw-radio-tests/meshcore.json
```

Then edit `~/openclaw-radio-tests/meshcore.json`:

- `gateway.publicKey`: the gateway radio's full public key, 64 hex digits
  (the MeshCore app shows it when you share the contact)
- `gateway.host`: the gateway radio's address. Add any other gateway radio
  (the Meshtastic one) to `forbidden.hosts`
- `peer`: the test peer's address, or `"transport": "serial"` with
  `"serialPath"`. Put the USB ports of any gateway radio into
  `forbidden.serialPaths`
- `gateway.logFile`: the file the gateway LaunchAgent writes. To find it:

```
plutil -p ~/Library/LaunchAgents/ai.openclaw.gateway.plist
```

  and use the `StandardOutPath` value.

Pair the test peer once. Run the harness (next section). The first DM gets a
pairing code, which shows in gateway.log and in:

```
openclaw pairing list meshcore
```

Approve it with:

```
openclaw pairing approve meshcore CODE
```

## Each run

Always start with a dry run. It connects to the peer, runs preflight and
transmits nothing:

```
cd ~/openclaw-radio-tests/openclaw-meshcore
```

```
npx tsx radio-tests/meshcore/run.ts --config ~/openclaw-radio-tests/meshcore.json --dry-run
```

Then the full run (about 10 minutes, most of it waiting):

```
npx tsx radio-tests/meshcore/run.ts --config ~/openclaw-radio-tests/meshcore.json
```

Run it again the next day. The replay-24h case replays a DM recorded at least
24.5 hours earlier (same sender timestamp and text), which is the only way to
check the 24 h replay window on air.

Ctrl-C stops the run. It finishes the current wait and sends nothing more.

Opt-in groups, added with `--with`:

- `cli`: an operator DM to the peer's full key through
  `openclaw message send`. It goes through the running gateway like any send
  you type yourself
- `ping`: sends `!ping` and expects the plugin's own `pong`, without an agent
  turn. Needs the peer's full key in `commandPingAllowFrom` on the gateway
  (your config change, not done by the harness)
- `stress`: the turn-budget case sends up to 11 DMs in 10 minutes (11 agent
  turns)

Example:

```
npx tsx radio-tests/meshcore/run.ts --config ~/openclaw-radio-tests/meshcore.json --with cli
```

`--only dm,chunking` runs a subset. `--list` prints all cases.

The report is printed at the end and saved as a .txt and a .json file under
`~/openclaw-radio-tests/results/`. The exit code is 0 when nothing failed.

## Reading the results

- PASS: the behaviour was seen on air and in gateway.log
- FAIL: the plugin did something it must not, for example it answered a
  replayed DM
- INCONCLUSIVE: the radio path hid the answer (a frame was lost, or the agent
  worded its reply differently). Repeat the case
- SKIP: a precondition was missing (an opt-in, or nothing old enough to
  replay yet)

## Cases and what they cover

| Case | Checks | Release item |
| --- | --- | --- |
| preflight | peer is not the gateway, EU 10 % sub-band, knows the gateway, path or flood allowance | safety |
| dm | DM in, agent reply out | DM path |
| reaction-in | a MeshCore One reaction gives a reaction line and no turn | reactions (#137) |
| chunking | long reply: every part at most 127 B, valid UTF-8, `[i/n]` numbering complete | chunking |
| ping | `!ping` answered by the plugin, not the agent | native commands |
| replay-fresh | same timestamp and text with another attempt byte is dropped, no turn | replay drops (#140) |
| replay-24h | DM from a run 24.5 h or more earlier is dropped, no turn | replay drops (#140) |
| cli-full-key-dm | operator DM to a full key reaches the right node | full-key DM (#135) |
| airtime-ledger | the gateway's airtime ledger charges at least the airtime heard on air | airtime limits (#138, #139) |
| turn-budget | the gateway stops answering after the per-sender cap | turn budget (#123) |

## What this suite cannot show on air

- A 6-byte key prefix collision (#135 refuses a full-key DM then) needs two
  nodes whose keys share 48 bits. That cannot be produced on demand, so it is
  covered by the unit tests in `src/send.test.ts`.
- MeshCore has no channel-key DM class, so there is no weak-DM case. Every DM
  is encrypted to the recipient's key and MAC-checked by the node.

## Clean up

The harness keeps nothing on the gateway side. To remove it:

```
trash ~/openclaw-radio-tests
```
