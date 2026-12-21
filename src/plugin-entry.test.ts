import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import entry from "../index.js";

type DashboardEntry = { method: string };

const manifest = JSON.parse(
  readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"),
) as { dashboard?: { dataBindings?: DashboardEntry[]; actionVerbs?: DashboardEntry[] } };

/** Run the plugin entry the way the host does and collect its gateway methods. */
function gatewayMethodsIn(registrationMode: "full" | "discovery"): string[] {
  const methods: string[] = [];
  const api = new Proxy(
    {
      registrationMode,
      runtime: {},
      registerGatewayMethod: (method: string) => methods.push(method),
    } as Record<string, unknown>,
    { get: (target, key) => (key in target ? target[key as string] : () => undefined) },
  );
  entry.register(api as unknown as Parameters<typeof entry.register>[0]);
  return methods;
}

// The host refuses the whole plugin when a method declared in the manifest is
// not registered. The gateway loads in full mode, the CLI in discovery mode.
describe("plugin entry", () => {
  const declared = [
    ...(manifest.dashboard?.dataBindings ?? []),
    ...(manifest.dashboard?.actionVerbs ?? []),
  ].map((binding) => binding.method);

  it.each(["full", "discovery"] as const)("registers every declared dashboard method in %s mode", (mode) => {
    expect(declared.length).toBeGreaterThan(0);
    const methods = gatewayMethodsIn(mode);
    expect(methods).toEqual(expect.arrayContaining(declared));
    expect(new Set(methods).size).toBe(methods.length);
    // The first case loads the whole channel module, which is slow on a busy CI runner.
  }, 30_000);
});
