import { listEnabledMeshcoreAccounts } from "./accounts.js";
import { REPORT_METHOD, writeDashboardReport } from "./dashboard-report.js";
import { buildDashboardSnapshot, DASHBOARD_METHOD, type DashboardAccountInput } from "./dashboard.js";
import { getMeshcoreRuntime } from "./runtime.js";
import type { CoreConfig } from "./types.js";

type RespondFn = (ok: boolean, payload?: unknown, error?: { code: string; message: string }) => void;

type GatewayMethodApi = {
  registerGatewayMethod?: (
    method: string,
    handler: (opts: { params: Record<string, unknown>; respond: RespondFn }) => unknown,
    opts?: { scope?: "operator.read" | "operator.write" },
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
      stationHistoryDays: a.config.stationHistoryDays,
      radioAlerts: a.config.radioAlerts,
      reportFooter: a.config.reportFooter,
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
      historyDays: params?.historyDays,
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
 * Write the static HTML report for chats and email and answer with its path.
 * Reads the same local state as the snapshot; never touches the radio.
 * An accountId that matches no enabled configured account is refused with
 * INVALID_REQUEST and nothing is written, so the file name only ever comes
 * from a configured account and the reports folder cannot grow.
 */
export function handleReportRequest(
  params: Record<string, unknown> | undefined,
  respond: RespondFn,
  loadConfig: () => CoreConfig | undefined,
  now = Date.now(),
): void {
  try {
    const accounts = dashboardAccountsFromConfig(loadConfig());
    const requested = params?.accountId;
    let accountId: string | undefined;
    if (requested !== undefined && requested !== null && requested !== "") {
      const match = typeof requested === "string" ? accounts.find((a) => a.accountId === requested) : undefined;
      if (!match) {
        respond(false, undefined, {
          code: "INVALID_REQUEST",
          message: "MeshCore report: unknown or disabled account",
        });
        return;
      }
      accountId = match.accountId;
    }
    const snapshot = buildDashboardSnapshot(accounts, {
      hours: params?.hours,
      historyDays: params?.historyDays,
      accountId,
      now,
    });
    const { path, bytes } = writeDashboardReport(snapshot, accountId);
    respond(true, { path, bytes, generatedAt: snapshot.generatedAt, hours: snapshot.hours, accounts: snapshot.accounts.length });
  } catch (err) {
    respond(false, undefined, {
      code: "UNAVAILABLE",
      message: `MeshCore report unavailable: ${err instanceof Error ? err.message : String(err)}`,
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
  const loadConfig = (): CoreConfig | undefined => {
    try {
      return getMeshcoreRuntime().config.current() as CoreConfig;
    } catch {
      return undefined;
    }
  };
  api.registerGatewayMethod(
    DASHBOARD_METHOD,
    ({ params, respond }) => handleDashboardRequest(params, respond, loadConfig),
    { scope: "operator.read" },
  );
  // Writes one bounded file in the plugin's own state dir; needs operator.write.
  api.registerGatewayMethod(
    REPORT_METHOD,
    ({ params, respond }) => handleReportRequest(params, respond, loadConfig),
    { scope: "operator.write" },
  );
}
