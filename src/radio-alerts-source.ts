import { getContactBookEntries } from "./contact-book.js";
import { readNodeStatusSnapshot } from "./node-status.js";
import { bytesToHex } from "./protocol.js";
import { readRemoteBattery } from "./remote-battery.js";
import { cleanRadioAlertLabel, type BatteryReading, type RadioAlertPolicy, type RadioAlertsConfig, type RadioReadings } from "./radio-alerts.js";

/** The node's counters are read about every 5 minutes while connected; older ones are left out. */
const STATS_MAX_AGE_MS = 2 * 3_600_000;
/** A remote node is asked once a day; after three days without an answer its last value is too old. */
const REMOTE_BATTERY_MAX_AGE_MS = 72 * 3_600_000;
/** Below this there is no battery on the input, only stray voltage. */
const MIN_BATTERY_MV = 2500;

export type MeshcoreRadioAlertsConfig = Omit<RadioAlertsConfig, "watchNodes"> & {
  batteryLowMv?: number;
  watchNodes?: Array<{ id: string; label?: string; quietHours?: number; askBattery?: boolean; batteryLowMv?: number }>;
};

export function resolveRadioAlertPolicy(config: MeshcoreRadioAlertsConfig = {}): RadioAlertPolicy {
  const low = config.batteryLowMv ?? 3500;
  return {
    noiseRiseDb: config.noiseRiseDb ?? 6,
    noiseLimitDbm: config.noiseLimitDbm ?? -95,
    receptionDropPercent: config.receptionDropPercent ?? 50,
    // A repeater advertises to the whole mesh every 47 hours by default.
    quietHours: config.quietHours ?? 72,
    reminderDays: config.reminderDays ?? 7,
    // The voltage sags for a moment while the node transmits, so one low reading is not enough.
    battery: { low, okFor: (limit) => limit + 150, confirm: 3, unit: "mV", format: (value) => `${(value / 1000).toFixed(2)} V` },
  };
}

function ownBattery(accountId: string, nowMs: number): BatteryReading | undefined {
  const stats = readNodeStatusSnapshot(accountId)?.stats;
  const value = stats?.core?.batteryMv;
  const at = Date.parse(stats?.capturedAt ?? "");
  return value !== undefined && value >= MIN_BATTERY_MV && nowMs - at <= STATS_MAX_AGE_MS ? { value, at } : undefined;
}

/** From the contact book, the node status file and the last battery answers. Nothing is sent from here. */
export function collectRadioReadings(
  accountId: string,
  config: MeshcoreRadioAlertsConfig | undefined,
  nowMs: number,
): RadioReadings {
  const watch = config?.watchNodes ?? [];
  const contacts = watch.length > 0 ? getContactBookEntries(accountId) : [];
  const answers = watch.some((node) => node.askBattery) ? readRemoteBattery(accountId) : {};
  const nodes = new Map<string, RadioReadings["nodes"][number]>();
  for (const { id, label, quietHours, askBattery, batteryLowMv } of watch) {
    const key = id.trim().replace(/^!/, "").toLowerCase();
    // Every advert carries a new time from the station's own clock. Only the change
    // counts, so a station with a wrong clock works too. Adverts are signed.
    const adverts = contacts
      .filter((entry) => bytesToHex(entry.publicKey).toLowerCase().startsWith(key))
      .map((entry) => entry.lastAdvert);
    const shortId = key.slice(0, 12);
    const { at = 0, mv = 0 } = (askBattery && answers[shortId]) || {};
    nodes.set(shortId, {
      id: shortId,
      label: cleanRadioAlertLabel(label),
      // Only a change counts, so an answer simply adds its time: a node that answers was heard.
      heardMark: Math.max(0, ...adverts) + at || undefined,
      quietHours,
      // One reading a day, taken while the node does not transmit: no need to wait for more.
      ...(mv >= MIN_BATTERY_MV && nowMs - at <= REMOTE_BATTERY_MAX_AGE_MS ? { battery: { value: mv, at, confirm: 1 } } : {}),
      batteryLow: batteryLowMv,
    });
  }
  return { ownBattery: ownBattery(accountId, nowMs), nodes: [...nodes.values()] };
}
