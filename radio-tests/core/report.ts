/**
 * Writes the run report: a JSON file for tooling and a plain text summary
 * that can be pasted into a PR or the release checklist.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CaseResult } from "./runner.js";

export type RunReport = {
  plugin: string;
  startedAt: string;
  finishedAt: string;
  harnessCommit?: string;
  peer: Record<string, unknown>;
  gateway: Record<string, unknown>;
  airtime: { peerRunMs: number; peerHourMs: number; gatewayObservedMs: number };
  stopped?: string;
  siteWarning?: string;
  results: CaseResult[];
};

export function formatSummary(report: RunReport): string {
  const counts = new Map<string, number>();
  for (const r of report.results) counts.set(r.status, (counts.get(r.status) ?? 0) + 1);
  const lines: string[] = [];
  lines.push(`Radio test run: ${report.plugin}`);
  lines.push(`Started ${report.startedAt}, finished ${report.finishedAt}`);
  if (report.harnessCommit) lines.push(`Harness commit ${report.harnessCommit}`);
  lines.push(`Peer: ${JSON.stringify(report.peer)}`);
  lines.push(`Gateway: ${JSON.stringify(report.gateway)}`);
  lines.push(
    `Airtime: peer ${(report.airtime.peerRunMs / 1000).toFixed(1)} s this run, ${(report.airtime.peerHourMs / 1000).toFixed(1)} s in the last hour; gateway replies heard ${(report.airtime.gatewayObservedMs / 1000).toFixed(1)} s`,
  );
  if (report.siteWarning) lines.push(`WARNING: ${report.siteWarning}`);
  if (report.stopped) lines.push(`STOPPED: ${report.stopped}`);
  lines.push(
    `Result: ${["PASS", "FAIL", "INCONCLUSIVE", "SKIP"].map((s) => `${counts.get(s) ?? 0} ${s}`).join(", ")}`,
  );
  lines.push("");
  for (const r of report.results) {
    lines.push(`${r.status.padEnd(12)} ${r.id} (${r.covers.join(", ") || "-"}): ${r.summary}`);
    for (const e of r.evidence ?? []) lines.push(`             ${e}`);
  }
  return `${lines.join("\n")}\n`;
}

export function writeReport(dir: string, report: RunReport): { json: string; text: string } {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = report.startedAt.replace(/[:.]/g, "-");
  const json = join(dir, `${stamp}-${report.plugin}.json`);
  const text = join(dir, `${stamp}-${report.plugin}.txt`);
  writeFileSync(json, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(text, formatSummary(report), { mode: 0o600 });
  return { json, text };
}
