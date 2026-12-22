# Contributing to openclaw-meshcore

By opening a pull request you agree that your contribution is licensed under the MIT licence of this repository (see `LICENSE`). New runtime dependencies must use a permissive licence; `npm run licenses` checks this.

## Testing

```bash
npm run typecheck && npm run test && npm run build
```

The suite carries three guards that exist because each of them once burned
production: keep them green, and extend them instead of deleting:

- **SDK surface guard** (`src/sdk-surface.test.ts`): scans the shipped
  sources at test time and asserts every `openclaw/plugin-sdk/*` value
  import exists as a real export of the installed host package. A host
  release that removes an export fails this test before release, not at
  gateway boot. Before upgrading a gateway host, run it against the target
  release: `npm i -D openclaw@<target> && npx vitest run sdk-surface`.
- **Gateway lifecycle test** (`src/gateway.lifecycle.test.ts`): the
  monitor handle contract: start resolves a handle with `stop()`, abort
  calls it exactly once, the lifecycle resolves after the stop.
- **State isolation** (`tests/setup.ts` via vitest `setupFiles`, plus
  `src/test-isolation.guard.test.ts`): every test worker redirects
  `OPENCLAW_STATE_DIR` and `TMPDIR` into a per-run root that is deleted
  in `afterAll`, pass or fail; a tripwire fails the file if anything
  lands in the inherited temp dir. Never let a test write into the
  operator's real `~/.openclaw` state: the gateway exports
  `TMPDIR=~/.openclaw/tmp` to child processes, so an unredirected
  `mkdtemp` lands inside live state.


## Radio tests

`radio-tests/` holds the tests on real radios. They have two parts:

- The offline part (`radio-tests/**/*.test.ts`) runs with `npm test` and in CI. The radio is simulated.
- The on-air part needs a running gateway, its radio and a test node of your own. It runs only on the machine with the gateway, never in CI. See [radio-tests/RUNBOOK.md](radio-tests/RUNBOOK.md).

If your change adds something that only shows on a real radio, add a case to `radio-tests/meshcore/cases.ts` and a line to the table in the runbook. On a gateway host with unattended runs installed, new cases run by themselves after the next plugin update, once the copy of the repository there is updated.

`radio-tests/core/` and `radio-tests/install-auto.sh` are shared with openclaw-meshtastic. Change them in both, on branches with the same name.

## Adding or changing a channel config field

The MeshCore channel config is defined in **two** places that must stay in sync:

1. **`src/meshcore-channel-config.schema.json`**: the canonical JSON Schema source.
   - `properties` describes the root `channels.meshcore` object.
   - `$defs.account.properties` describes each entry in `channels.meshcore.accounts`.
2. **`src/config-schema.ts`**: the hand-written Zod schema used at runtime.
   - `MeshcoreConfigSchema` describes the root config.
   - `MeshcoreAccountSchema` describes each per-account config.

The manifest (`openclaw.plugin.json`) is **generated**. Do not edit its
`channelConfigs.meshcore.schema` block by hand.

### Workflow

1. Edit the canonical JSON Schema in `src/meshcore-channel-config.schema.json`.
   - Add the field to `properties` for the root config.
   - Add it to `$defs.account.properties` too if it also belongs on per-account configs.
   - Keep both copies identical for shared fields.

2. Mirror the change in `src/config-schema.ts`:
   - Add the field to `MeshcoreAccountSchemaBase` so it appears in both the root
     and per-account Zod schemas (unless it is root-only, like `accounts` or
     `defaultAccount`).

3. Regenerate the manifest:
   ```bash
   npm run sync-manifest
   ```

4. Verify the drift guards pass:
   ```bash
   npm run typecheck
   npm run test
   npm run build
   ```

The test `committed manifest matches sync-manifest output` will fail if you
forget to run `npm run sync-manifest`. The test `canonical and manifest schemas
match zod keys` will fail if the Zod schema and canonical JSON Schema disagree
on which keys exist.

### Why two sources?

- The JSON Schema is the single source of truth for the plugin manifest and for
  any external JSON-Schema consumers (OpenClaw Control UI, validation tools).
- The Zod schema is the runtime source of truth: it supplies defaults, performs
  cross-field refinement (e.g. `dmPolicy="open"` requires `allowFrom: ["*"]`),
  and gives TypeScript types to the rest of the plugin.

Keeping them aligned is enforced by tests, not by a heavy Zod-to-JSON-Schema
converter.

## Use placeholder data

This repository is public. Docs, tests, commit messages and pull request text must never contain real data from a real setup. Use these placeholders:

| Kind | Use | Not |
| --- | --- | --- |
| IP address | `192.0.2.x`, `198.51.100.x`, `203.0.113.x` (RFC 5737 documentation ranges) | your LAN addresses |
| Phone number | `+15555550123` (fictional 555-01xx range) | a real number, also not your own |
| Coordinates | `51.500729, -0.124625`, `51.4779, -0.0015` or `48.8589, 2.2945` | your home or node position |
| Public keys and prefixes | `aabbccdd1122...`, `0123456789abcdef...` | keys of real nodes |
| Names | `Home Gateway`, `Hilltop`, `@mybot` | real node, agent or person names |
| Paths | `~/.openclaw/...`, `/Users/you/...` | a real user name |
| Email | `name@example.com` | a real address |

## Privacy guard

The `privacy-guard` workflow checks every pull request and every push to `main`: added lines, commit messages, and the pull request title and body. It fails on real-looking phone numbers, IPv4 addresses outside the documentation ranges, precise coordinates other than the examples above, personal home paths and email addresses. It also checks a private denylist (names, numbers, places) that is stored in the `PRIVACY_DENYLIST` Actions secret and never in the repository. Findings name the file, line and rule, never the matched text.

A line that must keep such a value on purpose can carry the comment `privacy-guard: allow`. Use it rarely.

### Approving a finding

`privacy-guard` is a required check on `main`, so a pull request with a finding cannot be merged until the finding is fixed or approved. Only the maintainer can approve: add the `privacy-approved` label to the pull request. The check runs again and passes only when the label was applied by a login listed in `PRIVACY_APPROVERS` in the workflow. A label added by anyone else does not count.

An approval covers only the commits that were reviewed. Every new push removes the label, and the check fails again until the maintainer adds it again. After the merge, the check on `main` accepts the approval of the merged pull request.

The same check can run on your machine before each commit:

```
git config core.hooksPath .githooks
```

The hooks read the private denylist from `~/.config/openclaw-privacy/denylist.txt` (one term per line, matched case-insensitively as a whole word, `#` starts a comment), or from the file named in `PRIVACY_DENYLIST_FILE`. Without that file only the generic checks run.

To check a branch by hand:

```
node scripts/privacy-guard.mjs --range origin/main..HEAD
```

## Releasing

See [docs/PUBLISHING.md](docs/PUBLISHING.md) for the ClawHub release flow and
the metadata contract the registry inspector enforces (including the
runtime-entrypoint trap that blocked the first attempt).
