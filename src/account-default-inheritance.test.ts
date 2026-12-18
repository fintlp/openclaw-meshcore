import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { materializeWithHostValidator } from "../tests/host-plugin-schema-validator.js";
import { resolveMeshcoreAccount } from "./accounts.js";
import { effectiveSendRateLimitConfig, resolveAccountAirtime } from "./airtime-limits.js";
import type { CoreConfig } from "./types.js";

const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
const manifestSchema = manifest.channelConfigs.meshcore.schema;

const FULL_KEY = "!" + "ab".repeat(32);

async function resolve(config: Record<string, unknown>, accountId?: string) {
  const value = await materializeWithHostValidator(manifestSchema, config);
  return {
    value,
    account: resolveMeshcoreAccount({ cfg: { channels: { meshcore: value } } as CoreConfig, accountId }),
  };
}

describe("host-materialized config (OpenClaw fills schema defaults)", () => {
  it("leaves sendRateLimit.maxSends unset so the airtime-derived limit applies", async () => {
    const { value, account } = await resolve({ host: "192.0.2.10" });
    expect(value.sendRateLimit).toEqual({ enabled: true, windowMs: 600_000 });
    const effective = effectiveSendRateLimitConfig({
      sendRateLimit: account.config.sendRateLimit,
      airtime: resolveAccountAirtime(account.accountId, account.config.airtimeBudget),
      chunkLimitBytes: 127,
    });
    expect(effective.maxSends).toBe(34);
  });

  it("keeps an explicit maxSends", async () => {
    const { account } = await resolve({ host: "192.0.2.10", sendRateLimit: { maxSends: 12 } });
    const effective = effectiveSendRateLimitConfig({
      sendRateLimit: account.config.sendRateLimit,
      airtime: resolveAccountAirtime(account.accountId, account.config.airtimeBudget),
      chunkLimitBytes: 127,
    });
    expect(effective.maxSends).toBe(12);
  });

  it("a named account inherits non-default root values", async () => {
    const { value, account } = await resolve(
      {
        host: "192.0.2.10",
        dmPolicy: "allowlist",
        allowFrom: [FULL_KEY],
        groupPolicy: "allowlist",
        groupMonitorMode: "session",
        chunkNumbering: false,
        sendRetry: { enabled: true },
        advertScope: "flood",
        contactBookMaxEntries: 50,
        contactBookExpiryDays: 7,
        accounts: { ops: { host: "192.0.2.11" } },
      },
      "ops",
    );
    expect(value.accounts.ops).toEqual({ host: "192.0.2.11" });
    expect(account.config.dmPolicy).toBe("allowlist");
    expect(account.config.groupPolicy).toBe("allowlist");
    expect(account.config.groupMonitorMode).toBe("session");
    expect(account.config.chunkNumbering).toBe(false);
    expect(account.config.sendRetry?.enabled).toBe(true);
    expect(account.config.advertScope).toBe("flood");
    expect(account.config.contactBookMaxEntries).toBe(50);
    expect(account.config.contactBookExpiryDays).toBe(7);
  });

  it("an explicit account value still wins, and an unset root still yields the safe default", async () => {
    const { account } = await resolve(
      { host: "192.0.2.10", accounts: { ops: { host: "192.0.2.11", groupMonitorMode: "session" } } },
      "ops",
    );
    expect(account.config.groupMonitorMode).toBe("session");
    expect(account.config.dmPolicy).toBe("pairing");
    expect(account.config.groupPolicy).toBe("disabled");
    expect(account.config.contactBookExpiryDays).toBe(30);
  });
});
