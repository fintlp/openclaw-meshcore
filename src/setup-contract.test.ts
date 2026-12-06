/**
 * Setup contract (#107): the runtime contract and the package.json projection
 * must agree, and the contract path must give the same config as the legacy
 * adapter it wraps.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { meshcorePlugin } from "./channel.js";
import { meshcoreSetupAdapter, meshcoreSetupContract } from "./setup-core.js";
import type { CoreConfig } from "./types.js";

const ACCOUNT_ID = "default";

type PackageJson = { openclaw: { channel: Record<string, unknown> } };
const packageJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as PackageJson;

function viaContract(input: Record<string, unknown>, cfg: CoreConfig = {} as CoreConfig) {
  return meshcoreSetupContract.applyAccountConfig({ cfg, accountId: ACCOUNT_ID, input }) as CoreConfig;
}

function viaLegacy(input: Record<string, unknown>, cfg: CoreConfig = {} as CoreConfig) {
  return meshcoreSetupAdapter.applyAccountConfig({
    cfg,
    accountId: ACCOUNT_ID,
    // biome-ignore lint/suspicious/noExplicitAny: legacy input bag
    input: input as any,
  }) as CoreConfig;
}

describe("meshcore setup contract", () => {
  it("is what the channel plugin exposes, without the deprecated setup slot", () => {
    expect(meshcorePlugin.setupContract).toBe(meshcoreSetupContract);
    expect(meshcorePlugin.setup).toBeUndefined();
  });

  it("matches openclaw.channel.setup.fields in package.json", () => {
    expect(packageJson.openclaw.channel.setup).toEqual(meshcoreSetupContract.metadata);
  });

  it("no longer declares the deprecated cliAddOptions", () => {
    expect(packageJson.openclaw.channel).not.toHaveProperty("cliAddOptions");
  });

  it("keeps the CLI flag names", () => {
    expect(meshcoreSetupContract.metadata.fields.map((field) => field.cli.flags)).toEqual([
      "--host <host>",
      "--dm-policy <policy>",
      "--use-env",
    ]);
  });

  it.each([
    { host: "node.local" },
    { host: "node.local:5001" },
    { host: "192.0.2.10", dmPolicy: "allowlist" },
    { host: "node.local", dmPolicy: "OPEN" },
    { host: "node.local", dmPolicy: "bogus" },
    { host: "node.local", name: "Shelf node", useEnv: false },
  ])("writes the same config as the legacy adapter for %o", (input) => {
    expect(viaContract(input)).toEqual(viaLegacy(input));
  });

  it("keeps pairing as the default when no dm policy is given", () => {
    const section = viaContract({ host: "node.local" }).channels?.meshcore;
    expect(section?.dmPolicy).toBeUndefined();
  });

  it("rejects options it does not declare", () => {
    const parsed = meshcoreSetupContract.parseInput({ host: "node.local", port: "5002" });
    expect(parsed.ok).toBe(false);
  });

  it("still requires a host unless --use-env is set", () => {
    const validate = (input: Record<string, unknown>) =>
      meshcoreSetupContract.validateInput?.({ cfg: {} as CoreConfig, accountId: ACCOUNT_ID, input });
    expect(validate({ useEnv: false })).toMatch(/host/);
    expect(validate({ host: "node.local", useEnv: false })).toBeNull();
    expect(validate({ useEnv: true })).toBeNull();
  });
});
