import { readFileSync } from "node:fs";

/**
 * Credit line for generated reports, the dashboard widget and maps:
 * "Generated with <plugin> v<version> for OpenClaw by fintlp", linking the
 * repository. On by default; `reportFooter: false` in the channel or account
 * config turns it off. Holds no user data.
 */

export const PLUGIN_PACKAGE = "openclaw-meshcore";
export const PLUGIN_REPO_URL = "https://github.com/fintlp/openclaw-meshcore";

export type ReportCredit = { plugin: string; version?: string; url: string };

let cachedVersion: string | null | undefined;

/** The installed plugin version from package.json (src/ and dist/ both sit one level below it). */
export function pluginVersion(): string | undefined {
  if (cachedVersion === undefined) {
    try {
      const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
      cachedVersion = typeof pkg.version === "string" && /^[0-9A-Za-z.+-]{1,32}$/.test(pkg.version) ? pkg.version : null;
    } catch {
      cachedVersion = null;
    }
  }
  return cachedVersion ?? undefined;
}

/** The credit, or undefined when any selected account turned the footer off. */
export function reportCredit(accounts: Array<{ reportFooter?: boolean }>): ReportCredit | undefined {
  if (accounts.some((a) => a.reportFooter === false)) {
    return undefined;
  }
  const version = pluginVersion();
  return version ? { plugin: PLUGIN_PACKAGE, version, url: PLUGIN_REPO_URL } : { plugin: PLUGIN_PACKAGE, url: PLUGIN_REPO_URL };
}

/** One line of plain text, for maps and other files the agent draws itself. */
export function creditText(credit: ReportCredit): string {
  return `Generated with ${credit.plugin}${credit.version ? ` v${credit.version}` : ""} for OpenClaw by fintlp`;
}
