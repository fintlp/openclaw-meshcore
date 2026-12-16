import { listEnabledMeshcoreAccounts } from "./accounts.js";
import { buildDashboardSnapshot, DASHBOARD_METHOD, type DashboardAccountInput } from "./dashboard.js";
import { getMeshcoreRuntime } from "./runtime.js";
import type { CoreConfig } from "./types.js";

type RespondFn = (ok: boolean, payload?: unknown, error?: { code: string; message: string }) => void;

type GatewayMethodApi = {
  registerGatewayMethod?: (
    method: string,
    handler: (opts: { params: Record<string, unknown>; respond: RespondFn }) => unknown,
    opts?: { scope?: "operator.read" },
  ) => void;
};

/** Accounts as the dashboard sees them; never throws. */
export function dashboardAccountsFromConfig(cfg: CoreConfig | undefined): DashboardAccountInput[] {
  if (!cfg) {
    return [];
  }
  try {
    return listEnabledMeshcoreAccounts(cfg).map((a) => ({
      accountId: a.accountId,
      name: a.name,
      airtimeBudget: a.config.airtimeBudget,
      groupMonitorMode: a.config.groupMonitorMode,
      groupLogRetentionHours: a.config.groupLog?.retentionHours,
    }));
  } catch {
    return [];
  }
}

export function handleDashboardRequest(
  params: Record<string, unknown> | undefined,
  respond: RespondFn,
  loadConfig: () => CoreConfig | undefined,
  now = Date.now(),
): void {
  try {
    const snapshot = buildDashboardSnapshot(dashboardAccountsFromConfig(loadConfig()), {
      hours: params?.hours,
      accountId: params?.accountId,
      now,
    });
    respond(true, snapshot);
  } catch (err) {
    respond(false, undefined, {
      code: "UNAVAILABLE",
      message: `MeshCore dashboard unavailable: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

/**
 * Register the read-only dashboard feed. operator.read only: it reads local
 * state and never touches the radio. Declared in openclaw.plugin.json under
 * dashboard.dataBindings so a pinned widget can call it after the owner's grant.
 */
export function registerDashboardMethod(api: GatewayMethodApi): void {
  if (typeof api.registerGatewayMethod !== "function") {
    return;
  }
  api.registerGatewayMethod(
    DASHBOARD_METHOD,
    ({ params, respond }) =>
      handleDashboardRequest(params, respond, () => {
        try {
          return getMeshcoreRuntime().config.current() as CoreConfig;
        } catch {
          return undefined;
        }
      }),
    { scope: "operator.read" },
  );
}
