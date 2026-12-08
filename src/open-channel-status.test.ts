import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MeshcoreChannelLabel } from "./channel-class.js";
import type { CoreConfig } from "./types.js";

const { getDeviceMock } = vi.hoisted(() => ({ getDeviceMock: vi.fn() }));

vi.mock("./device-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./device-client.js")>();
  return { ...actual, getMeshcoreDevice: getDeviceMock };
});

import { resolveMeshcoreAccount } from "./accounts.js";
import { meshcorePlugin } from "./channel.js";
import { resetOpenChannelWarningsForTests, warnAdmittedOpenChannels } from "./monitor.js";
import { probeMeshcore } from "./probe.js";

const LABELS: MeshcoreChannelLabel[] = [
  { index: 0, name: "Public", keyClass: "public-key", access: "open" },
  { index: 1, name: "#test", keyClass: "hashtag", access: "open" },
  { index: 2, name: "team", keyClass: "private", access: "private" },
];

function cfgWith(meshcore: Record<string, unknown>): CoreConfig {
  return { channels: { meshcore: { host: "192.0.2.10", port: 5000, ...meshcore } } } as unknown as CoreConfig;
}

describe("open channel warning on connect (#131)", () => {
  beforeEach(() => {
    resetOpenChannelWarningsForTests();
  });

  it("warns once per admitted open channel and stays quiet on an identical reconnect", () => {
    const cfg = cfgWith({ channels: [0, 1, 2], groupPolicy: "open" });
    const account = resolveMeshcoreAccount({ cfg });
    const warn = vi.fn();

    const lines = warnAdmittedOpenChannels({ cfg, account, labels: LABELS, warn });
    expect(lines).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(lines[0]).toContain('channel:0 "Public" is open');
    expect(lines[0]).toContain("built-in public key");
    expect(lines[1]).toContain('channel:1 "#test" is open');

    expect(warnAdmittedOpenChannels({ cfg, account, labels: LABELS, warn })).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("does not warn when groupPolicy is disabled", () => {
    const cfg = cfgWith({ channels: [0, 1], groupPolicy: "disabled" });
    const account = resolveMeshcoreAccount({ cfg });
    const warn = vi.fn();
    expect(warnAdmittedOpenChannels({ cfg, account, labels: LABELS, warn })).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not warn for a private allowlisted channel", () => {
    const cfg = cfgWith({ channels: [2], groupPolicy: "allowlist", groups: { "channel:2": {} } });
    const account = resolveMeshcoreAccount({ cfg });
    const warn = vi.fn();
    warnAdmittedOpenChannels({ cfg, account, labels: LABELS, warn });
    expect(warn).not.toHaveBeenCalled();
  });

  it("never throws, even when the warn sink throws", () => {
    const cfg = cfgWith({ channels: [0], groupPolicy: "open" });
    const account = resolveMeshcoreAccount({ cfg });
    expect(() =>
      warnAdmittedOpenChannels({
        cfg,
        account,
        labels: LABELS,
        warn: () => {
          throw new Error("sink down");
        },
      }),
    ).not.toThrow();
  });
});

describe("open label in probe, status and directory (#131)", () => {
  beforeEach(() => {
    getDeviceMock.mockReset();
  });

  it("probe reports listened channels and admitted open groups from the live connection", async () => {
    getDeviceMock.mockReturnValue({ accountId: "default", connected: true, channels: LABELS });
    const cfg = cfgWith({
      channels: [0, 2],
      groupPolicy: "allowlist",
      groups: { "channel:0": {} },
    });
    const probe = await probeMeshcore(cfg);
    expect(probe.ok).toBe(true);
    expect(probe.channels).toEqual([
      { target: "channel:0", name: "Public", access: "open", keyClass: "public-key", admitted: true },
      { target: "channel:2", name: "team", access: "private", keyClass: "private", admitted: false },
    ]);
    expect(probe.openGroups).toEqual(["channel:0"]);
  });

  it("status summary lists admitted open groups", async () => {
    getDeviceMock.mockReturnValue({ accountId: "default", connected: true, channels: LABELS });
    const cfg = cfgWith({ channels: [0, 1, 2], groupPolicy: "open" });
    const account = resolveMeshcoreAccount({ cfg });
    const summary = await meshcorePlugin.status!.buildChannelSummary!({
      account,
      cfg,
      defaultAccountId: "default",
      snapshot: { accountId: "default" },
    } as never);
    expect(summary.openGroups).toEqual(["channel:0", "channel:1"]);
  });

  it("status summary has no open groups when groups are disabled or there is no live connection", async () => {
    const disabled = cfgWith({ channels: [0], groupPolicy: "disabled" });
    getDeviceMock.mockReturnValue({ accountId: "default", connected: true, channels: LABELS });
    const a = await meshcorePlugin.status!.buildChannelSummary!({
      account: resolveMeshcoreAccount({ cfg: disabled }),
      cfg: disabled,
      defaultAccountId: "default",
      snapshot: { accountId: "default" },
    } as never);
    expect(a.openGroups).toEqual([]);

    getDeviceMock.mockReturnValue(undefined);
    const open = cfgWith({ channels: [0], groupPolicy: "open" });
    const b = await meshcorePlugin.status!.buildChannelSummary!({
      account: resolveMeshcoreAccount({ cfg: open }),
      cfg: open,
      defaultAccountId: "default",
      snapshot: { accountId: "default" },
    } as never);
    expect(b.openGroups).toEqual([]);
  });

  it("directory marks groups on open channels", async () => {
    getDeviceMock.mockReturnValue({ accountId: "default", connected: true, channels: LABELS });
    const cfg = cfgWith({
      groupPolicy: "allowlist",
      groups: { "channel:0": {}, "channel:2": {}, "channel:5": {} },
    });
    const entries = await meshcorePlugin.directory!.listGroups!({ cfg, accountId: "default" } as never);
    const byId = Object.fromEntries(entries.map((entry) => [entry.id, entry]));
    expect(byId["channel:0"]?.name).toBe("channel:0 (open)");
    expect(byId["channel:0"]?.raw).toEqual({ channelName: "Public", access: "open", keyClass: "public-key" });
    expect(byId["channel:2"]?.name).toBe("channel:2");
    expect(byId["channel:5"]?.name).toBe("channel:5");
  });

  it("directory marks groups whose key could not be read", async () => {
    getDeviceMock.mockReturnValue({
      accountId: "default",
      connected: true,
      channels: [...LABELS, { index: 6, name: "", keyClass: "unknown", access: "unknown" }],
    });
    const cfg = cfgWith({ groupPolicy: "allowlist", groups: { "channel:6": {} } });
    const entries = await meshcorePlugin.directory!.listGroups!({ cfg, accountId: "default" } as never);
    const byId = Object.fromEntries(entries.map((entry) => [entry.id, entry]));
    expect(byId["channel:6"]?.name).toBe("channel:6 (key unreadable)");
  });

  it("directory falls back to plain ids without a live connection", async () => {
    getDeviceMock.mockReturnValue(undefined);
    const cfg = cfgWith({ groupPolicy: "allowlist", groups: { "channel:0": {} } });
    const entries = await meshcorePlugin.directory!.listGroups!({ cfg, accountId: "default" } as never);
    expect(entries.map((entry) => entry.name)).toEqual(["channel:0"]);
  });
});
