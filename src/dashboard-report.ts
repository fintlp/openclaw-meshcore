import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { DashboardAccount, DashboardSnapshot } from "./dashboard.js";
import { pluginStateDir } from "./state-dir.js";

/**
 * Static HTML report (B-50) for chats and email. Port of openclaw-meshtastic.
 *
 * One self-contained file: inline CSS and SVG, no JavaScript, no external
 * resources, so it opens in a phone's file viewer and in mail clients. Built
 * from the same read-only snapshot as the live widget (no positions, keys or
 * message text). Every mesh-supplied string is HTML-escaped.
 */

export const REPORT_METHOD = "meshcore.dashboard.report";
export const REPORT_BASENAME = "meshcore-report";
const MAX_TABLE_ROWS = 20;

let testReportDir: string | undefined;

/** @internal */
export function setReportDirForTests(dir: string | undefined): void {
  testReportDir = dir;
}

export function reportDir(): string {
  return testReportDir ?? join(pluginStateDir(), "reports");
}

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const fmt = (v: number | undefined | null, unit = ""): string =>
  v === undefined || v === null || !Number.isFinite(v) ? "-" : `${v}${unit}`;

function ago(lastHeard: number, nowS: number): string {
  if (!lastHeard) return "-";
  const d = Math.max(0, nowS - lastHeard);
  return d < 3600 ? `${Math.round(d / 60)} min` : d < 86400 ? `${Math.round(d / 3600)} h` : `${Math.round(d / 86400)} d`;
}

/** Bar chart as inline SVG. Labels and tooltips are escaped. */
export function svgBars(values: number[], labels: string[], titles: string[], width = 560, height = 140): string {
  const pad = { l: 28, b: 18, t: 8 };
  const max = Math.max(1, ...values);
  const bw = (width - pad.l) / Math.max(1, values.length);
  const barW = Math.max(1, Math.min(40, bw - 2));
  const base = height - pad.b;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" role="img">`,
    `<line x1="${pad.l}" x2="${width}" y1="${base}" y2="${base}" class="grid"/>`,
    `<text x="0" y="${pad.t + 8}">${max}</text><text x="0" y="${base}">0</text>`,
  ];
  values.forEach((v, i) => {
    const x = pad.l + i * bw + (bw - barW) / 2;
    const h = (v / max) * (base - pad.t);
    parts.push(
      `<rect class="bar" x="${x.toFixed(1)}" y="${(base - h).toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="${Math.min(4, barW / 2).toFixed(1)}"><title>${escapeHtml(titles[i])}</title></rect>`,
    );
    if (labels[i]) {
      const cx = Math.min(pad.l + i * bw + bw / 2, width - 12);
      parts.push(`<text x="${cx.toFixed(1)}" y="${height - 4}" text-anchor="middle">${escapeHtml(labels[i])}</text>`);
    }
  });
  parts.push("</svg>");
  return parts.join("");
}

function tiles(a: DashboardAccount): Array<[string, string]> {
  const s = a.stations;
  const air = a.airtime;
  const own = a.own ?? { name: "" };
  const botPct = air.botBudgetMs ? Math.round((air.botUsedMs / air.botBudgetMs) * 100) : 0;
  const out: Array<[string, string]> = [
    [own.connectionState ?? "-", "link to the node"],
    [String(s.heard1h), "stations advertised 1 h"],
    [String(s.heard24h), `advertised 24 h (${s.total} known)`],
    [fmt(air.nodeTxPercent, " %"), "own node TX, last hour"],
    [air.budgetEnabled ? `${botPct} %` : "off", "bot airtime budget used"],
    [own.batteryMv ? `${(own.batteryMv / 1000).toFixed(2)} V` : "-", "own node battery"],
  ];
  if (own.noiseFloor !== undefined) out.push([`${own.noiseFloor} dBm`, "noise floor"]);
  if (own.reconnectCount !== undefined) out.push([String(own.reconnectCount), "link restarts"]);
  return out;
}

function accountSection(a: DashboardAccount, nowS: number): string {
  const gl = a.groupLog;
  const n = gl.perHour.length;
  const hourLabels = gl.perHour.map((_, i) => ((n - 1 - i) % 12 === 0 ? (i === n - 1 ? "now" : `-${n - 1 - i}h`) : ""));
  const hourTitles = gl.perHour.map((v, i) => `${n - 1 - i === 0 ? "this hour" : `${n - 1 - i} h ago`}: ${v}`);
  const order = ["0", "1", "2", "3", "4", "5", "6", "7", "flood"];
  const hopKeys = order.filter((k) => a.stations.byHops24h[k]);
  const hopVals = hopKeys.map((k) => a.stations.byHops24h[k]!);
  const hopLabels = hopKeys.map((k) => (k === "0" ? "direct" : k));
  const rows = a.nodes
    .filter((x) => !x.self)
    .slice(0, MAX_TABLE_ROWS)
    .map(
      (x) =>
        `<tr><td>${escapeHtml(x.name)}</td><td>${escapeHtml(x.role)}</td><td>${ago(x.lastHeard, nowS)}</td><td>${x.hopsAway === undefined ? "flood" : x.hopsAway}</td></tr>`,
    )
    .join("");
  const caption =
    gl.mode === "digest"
      ? `Group messages per hour, last ${n} h (log keeps ${gl.retentionHours} h, ${gl.entries} stored)`
      : "Group messages per hour: the group log is off";
  const senders = gl.topSenders.length
    ? `<p class="muted">Most active: ${gl.topSenders.map((t) => `${escapeHtml(t.name)} (${t.count})`).join(", ")}</p>`
    : "";
  return [
    `<section><h2>${escapeHtml(a.name || a.accountId)}${a.own ? ` · ${escapeHtml(a.own.name)}` : ""}</h2>`,
    `<div class="tiles">${tiles(a).map(([v, l]) => `<div class="tile"><b>${escapeHtml(v)}</b><span>${escapeHtml(l)}</span></div>`).join("")}</div>`,
    `<figure><figcaption>${escapeHtml(caption)}</figcaption>${svgBars(gl.perHour, hourLabels, hourTitles)}</figure>`,
    senders,
    hopKeys.length
      ? `<figure><figcaption>Stations that advertised in 24 h, by hops on the stored path</figcaption>${svgBars(hopVals, hopLabels, hopKeys.map((k, i) => `${hopLabels[i]}: ${hopVals[i]}`), 560, 120)}</figure>`
      : "",
    rows
      ? `<table><thead><tr><th>Contact</th><th>Type</th><th>Last advert</th><th>Hops</th></tr></thead><tbody>${rows}</tbody></table>`
      : `<p class="muted">No adverts in the last 24 h.</p>`,
    `</section>`,
  ].join("");
}

const STYLE = `
:root{color-scheme:light dark;--bg:#fff;--card:#f4f4f5;--text:#191919;--muted:#666;--border:#ddd;--series:#257de0}
@media (prefers-color-scheme:dark){:root{--bg:#191919;--card:#26262a;--text:#efefef;--muted:#9c9c9c;--border:#3a3a3f;--series:#338ced}}
body{margin:0;padding:16px;background:var(--bg);color:var(--text);font:14px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;max-width:640px}
h1{font-size:18px;margin:0 0 2px}h2{font-size:15px;margin:18px 0 8px}
.muted{color:var(--muted);font-size:12px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px}
.tile{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:8px 10px}
.tile b{display:block;font-size:20px;font-variant-numeric:tabular-nums}.tile span{font-size:12px;color:var(--muted)}
figure{margin:12px 0 0}figcaption{font-size:12px;color:var(--muted);margin-bottom:4px}
svg text{fill:var(--muted);font-size:10px}svg .bar{fill:var(--series)}svg .grid{stroke:var(--border)}
table{width:100%;border-collapse:collapse;font-size:12px;margin-top:12px}
th,td{text-align:left;padding:3px 6px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums}
`;

/** Render the whole report. Pure: no I/O. */
export function renderDashboardHtml(snapshot: DashboardSnapshot, title = "MeshCore stations"): string {
  const nowS = Math.floor(Date.parse(snapshot.generatedAt) / 1000);
  const when = snapshot.generatedAt.slice(0, 16).replace("T", " ");
  const body = snapshot.accounts.length
    ? snapshot.accounts.map((a) => accountSection(a, nowS)).join("")
    : `<p>No enabled account.</p>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><h1>${escapeHtml(title)}</h1><p class="muted">Generated ${escapeHtml(when)} UTC · current state from the node, history from the group log only · no positions, keys or message text</p>${body}</body></html>\n`;
}

/**
 * Write the report to <stateDir>/reports/<basename>[.<account>].html (mode
 * 0600, replaced atomically, one file per account selection so the folder
 * cannot grow). The caller passes only the id of a configured account. The
 * temp file has a random name and is created exclusively (never through an
 * existing file or link); the folder is tightened to 0700. Returns the path
 * and size.
 */
export function writeDashboardReport(snapshot: DashboardSnapshot, accountId?: string): { path: string; bytes: number } {
  const html = renderDashboardHtml(snapshot);
  const dir = reportDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // best effort: a folder we do not own keeps its mode
  }
  const safeAccount = accountId ? accountId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) : "";
  const path = join(dir, `${REPORT_BASENAME}${safeAccount ? `.${safeAccount}` : ""}.html`);
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const data = Buffer.from(html, "utf8");
  let created = false;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    created = true;
    try {
      let off = 0;
      while (off < data.length) {
        off += writeSync(fd, data, off, data.length - off);
      }
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (err) {
    if (created) {
      try {
        unlinkSync(tmp);
      } catch {
        // already gone
      }
    }
    throw err;
  }
  return { path, bytes: data.length };
}
