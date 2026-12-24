import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** File name of the station history, without account id and extension. */
export const STATION_HISTORY_BASENAME = "meshcore-station-history";

/** File name of the radio warning feed and its state file, without account id and extension. */
export const RADIO_ALERTS_BASENAME = "meshcore-radio-alerts";

/**
 * Resolve the directory that persistent plugin state files live in
 * (contact book, node-status snapshot, group log).
 *
 * Under vitest this NEVER resolves to the operator's real
 * `~/.openclaw/state`. Tests are expected to install their own per-test
 * path overrides, but a test that forgets one (or whose teardown fires an
 * async write after the override was cleared) would otherwise write live
 * state. Observed in the batch-2 review round 1: a disconnect ops write
 * landed after `afterEach` cleared the override and recreated
 * `meshcore-node-status.json` in the real state dir.
 */
export function pluginStateDir(): string {
  if (process.env.VITEST) {
    return join(tmpdir(), "meshcore-vitest-state");
  }
  return join(homedir(), ".openclaw", "state");
}
