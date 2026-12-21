# Compatibility

Verified combinations, with the date and evidence class. "Verified" = exercised live against real hardware; "expected" = follows from the protocol but untested by us.

## Plugin ↔ OpenClaw

The maintenance policy behind this matrix (tracked SDK surface, deprecation response, stable-tracking releases, host-floor bumps) lives in the [README](../README.md#compatibility--maintenance-policy).

| OpenClaw | Plugin | Status |
|---|---|---|
| 2026.12.16 | 2026.12.10 | ✅ verified (2026-12-20: 1214/1214 tests, typecheck, dist build; a real gateway with simulated nodes: update from 2026.12.9, DM round trip, restart without a replay, group log, report, map, security audit; no live-radio verification) |
| 2026.10.5 | 2026.12.10 | ✅ verified (2026-12-20: 1214/1214 tests, dist build; the same gateway test with a fresh install; no live-radio verification) |
| 2026.12.3 | 2026.12.3 | 🟡 running on the production host since 2026-12-07: registered, `openclaw doctor --fix` exits 0, `openclaw channels status --probe` no longer drops the live link; live DM round-trip still pending |
| 2026.10.5 | 2026.12.3 | ✅ verified (2026-12-07: 914/914 tests, typecheck, dist build on the floor host; no live-radio verification) |
| 2026.12.3 | 2026.12.1 | 🟡 installed on the production host (2026-12-06): registered, `openclaw doctor --fix` exits 0; live DM round-trip still pending |
| 2026.12.x | ≤ 2026.11.x | ❌ `openclaw doctor --fix` fails with ENOENT on `@serialport/parser-delimiter` (host bug openclaw/openclaw#207718); update the plugin to 2026.12.1 or newer |
| 2026.10.5 | 2026.10.13 | ✅ verified (2026-10-20: 432/432 tests, typecheck, dist build; registered + connected on the production host after the 2026-10-20 restart) |
| 2026.9.6 | 2026.10.1 | ✅ verified (2026-10-01 → 10-03) |
| 2026.9.8 | 2026.10.1 | ✅ verified (2026-10-04) |

Floor: OpenClaw ≥ 2026.10.5 (`peerDependencies`, `compat.pluginApi`, `install.minHostVersion`). It moved from ≥ 2026.10.1 in v2026.10.14; before that it moved from ≥ 2026.5.26 to ≥ 2026.10.1, because the `runPassiveAccountLifecycle` replacement API does not exist on 2026.5.26. The floor moves only in a minor release with a changelog callout. The ClawHub skill states the same floor, and `src/skills.test.ts` fails when the two disagree.

## Node firmware

| Device | Firmware | Status | Notes |
|---|---|---|---|
| Heltec WiFi LoRa 32 V4 | MeshCore companion 1.16 (TCP) | ✅ verified (2026-10-01 → 10-04) | Full two-way DM, contact sync, GPS adverts, battery (cmd 20), GetStats. Telemetry self-request is out of spec (expected: telemetry requests target *remote* nodes). |
| Heltec WiFi LoRa 32 V3 | MeshCore companion (TCP) | 🟡 expected | Same firmware family; untested by us. |
| ESP32-class node (WiFi) | MeshCore companion 1.19.0 (TCP) | 🟡 expected | Recommended firmware: rejects DMs with invalid UTF-8 text. Minimum versions and the reasons: README, "Versions to run, and why". |
| LilyGo handheld | MeshOS 1.3.6 | ✅ verified as peer (2026-10-01 → 10-03) | Adverts + DMs work once in the node's contact list. Quirks below. |

## Known interop quirks

- **Node firmware 1.16 silent drop**: DMs from senders not in the node contact list are silently discarded (see [NODE-SETUP.md](NODE-SETUP.md)). First thing to check when "nothing arrives."
- **MeshOS 1.3.6 auto-add gap**: its auto-add may not populate the *node's* contact list. Add the handheld on the node manually.
- **MeshOS 1.3.6 display quirk**: timestamps can render over message text on the handheld. Cosmetic, device-side, not the plugin.
- **MeshOS 1.3.6 telemetry**: does not answer Cayenne LPP telemetry requests (both the legacy cmd 39 and the recommended cmd 50/0x03 paths were probed with the device confirmed reachable; no answer). Treat remote telemetry as unsupported until a MeshOS update.
- **DeviceInfo parsing**: some nodes return variable-length DeviceInfo payloads the underlying library mis-aligns; firmware/model fields are best-effort.

## Transport

- **TCP companion protocol only.** BLE and serial transports are not implemented.
- One companion client per node (see [NODE-SETUP.md](NODE-SETUP.md)).

## Wire format notes

### Traceroute (`!trace`, `CMD_SEND_TRACE_PATH` / `0x89`)

Verified against the MeshCore companion-v1.18.0 firmware source and
`@liamcottle/meshcore.js` 1.15.0:

- A trace is source-routed out **and** back: the route is
  `[target]` for a direct neighbour, `[relay, target, relay]` behind one
  repeater, built from the contact book's out-path. The node that receives
  the packet after the last hop is the one that reports the `0x89` push.
- Supported path-hash widths are 1, 2 and 4 bytes (trace `flags` low 2 bits =
  `pathSz`, hash size = `1 << pathSz`). A 3-byte contact path is truncated to
  2-byte hashes for the trace: a shorter prefix still matches the node's
  `isHashMatch`. Routes needing more than 64 elements are refused.
- The contact `out_path_len` byte uses the packet path encoding (low 6 bits =
  hops, top 2 bits = hash size − 1, `0xFF` = unknown); the library hands it
  over as a **signed** int8, so it is decoded with `& 0xFF`.
- The plugin writes the request frame itself and parses the `0x89` push
  itself: meshcore.js 1.15.0 hardcodes `flags=0` in `sendCommandSendTracePath`
  and misreads the push whenever `path_sz > 0` (it reads `path_len` SNR
  bytes; the firmware sends `path_len >> path_sz` plus a final SNR).
- 🟡 **expected, live verification pending**: unit- and integration-tested
  against firmware-source semantics; no repeater in range yet for an on-air
  `!trace`. Expected: a trace to a direct repeater answers "direct" plus
  both link SNRs.

### Text frame cap (firmware 1.16)

- **127-byte text frame cap**: longer text is chunked by the plugin (`textChunkLimit` default 127). A limit configured above 127 is clamped back to 127 bytes; an oversized frame causes the node to **kick the TCP companion session** rather than truncating silently (observed live 2026-10-09 with MeshCore companion 1.16-class firmware).
- **Group channels: receive-only** by design, at the plugin level. Not a firmware limitation.

### SignedPlain direct messages (`txtType === 2`)

Verified against `@liamcottle/meshcore.js` 1.15.0 and companion-protocol firmware:

- Payload layout: `[4-byte sender_prefix][UTF-8 text]`.
- The library's `readString()` decodes the entire remaining payload as one
  string; the plugin parses out the prefix and text on the companion side.
- Only 4 bytes of signature material are present in the payload; full
  Ed25519 DM verification is not possible from the companion protocol.
- Advert signatures are verified by the radio firmware at admission. The
  companion protocol does not forward signature material (`NewAdvert` 0x8A
  frames have no signature field). Contact-book entries learned via advert
  pushes or contact-sync are transitively firmware-verified; contacts added
  manually on-device bypass that verification, and the contact record
  `type`/`flags` fields do not expose a manual-add marker (verified 2026-10-10).

## What we recommend for new deployments (2026-10)

- Node: Heltec V3/V4-class board, current MeshCore companion firmware, dedicated to the gateway.
- Peers: current MeshCore companion app or current MeshOS (≥ 1.3.6 recommended for the fixes since).
- Gateway: a current OpenClaw stable. The plugin's declared minimum is 2026.10.5; we only stand behind the matrix above.
