import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { DashboardAccount, DashboardSnapshot } from "./dashboard.js";
import type { RadioWarnings } from "./radio-alerts.js";
import type { StationHistoryDay } from "./station-history.js";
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

/** Bar chart as inline SVG: square bars, dotted half-scale line, mono axis text. Labels and tooltips are escaped. */
export function svgBars(values: number[], labels: string[], titles: string[], width = 560, height = 140): string {
  const pad = { l: 30, b: 18, t: 8 };
  const max = Math.max(1, ...values);
  const bw = (width - pad.l) / Math.max(1, values.length);
  const barW = Math.max(1, Math.min(36, bw - (bw > 6 ? 2 : 1)));
  const base = height - pad.b;
  const mid = base - (base - pad.t) / 2;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" role="img">`,
    `<line x1="${pad.l}" x2="${width}" y1="${pad.t}" y2="${pad.t}" class="tick"/>`,
    `<line x1="${pad.l}" x2="${width}" y1="${mid.toFixed(1)}" y2="${mid.toFixed(1)}" class="tick"/>`,
    `<text x="${pad.l - 6}" y="${pad.t + 4}" text-anchor="end">${max}</text>`,
    `<text x="${pad.l - 6}" y="${base}" text-anchor="end">0</text>`,
  ];
  values.forEach((v, i) => {
    const x = pad.l + i * bw + (bw - barW) / 2;
    const h = (v / max) * (base - pad.t);
    parts.push(
      `<rect class="bar" x="${x.toFixed(1)}" y="${(base - h).toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}"><title>${escapeHtml(titles[i])}</title></rect>`,
    );
    if (labels[i]) {
      const cx = pad.l + i * bw + bw / 2;
      const last = i === values.length - 1 && values.length > 8;
      parts.push(`<line x1="${cx.toFixed(1)}" x2="${cx.toFixed(1)}" y1="${base}" y2="${base + 3}" class="axis"/>`);
      parts.push(
        `<text x="${(last ? width : cx).toFixed(1)}" y="${height - 3}" text-anchor="${last ? "end" : "middle"}">${escapeHtml(labels[i])}</text>`,
      );
    }
  });
  parts.push(`<line x1="${pad.l}" x2="${width}" y1="${base}" y2="${base}" class="axis"/>`);
  parts.push("</svg>");
  return parts.join("");
}

/** A readout value split into number and unit, so the unit can be set smaller. */
function readout(value: string): string {
  const m = /^(-?[\d.]+)\s(%|dB|dBm|V)$/.exec(value);
  return m ? `${escapeHtml(m[1])}<small>${escapeHtml(m[2])}</small>` : escapeHtml(value);
}

function tiles(a: DashboardAccount): Array<[string, string, string?]> {
  const s = a.stations;
  const air = a.airtime;
  const own = a.own ?? { name: "" };
  const botPct = air.botBudgetMs ? Math.round((air.botUsedMs / air.botBudgetMs) * 100) : 0;
  const out: Array<[string, string, string?]> = [
    [own.connectionState ?? "-", "link to the node"],
    [String(s.heard1h), "advertised 1 h"],
    [String(s.heard24h), "advertised 24 h", `${s.total} known`],
    [fmt(air.nodeTxPercent, " %"), "own node TX, 1 h"],
    [air.budgetEnabled ? `${botPct} %` : "off", "bot airtime budget"],
    [own.batteryMv ? `${(own.batteryMv / 1000).toFixed(2)} V` : "-", "own node battery"],
  ];
  if (own.noiseFloor !== undefined) out.push([`${own.noiseFloor} dBm`, "noise floor"]);
  if (own.reconnectCount !== undefined) out.push([String(own.reconnectCount), "link restarts"]);
  return out;
}

/** Noise floor per day: a bar from the lowest to the highest value and a mark at the middle one. Empty without a history. */
export function svgNoise(days: StationHistoryDay[], width = 560, height = 110): string {
  const points = days.flatMap((day) => (day.gauges.noiseFloorDbm ? [{ date: day.date, ...day.gauges.noiseFloorDbm }] : []));
  if (points.length < 2) return "";
  const pad = { l: 34, b: 18, t: 8 };
  const low = Math.floor(Math.min(...points.map((p) => p.min)) / 10) * 10;
  const high = Math.max(low + 10, Math.ceil(Math.max(...points.map((p) => p.max)) / 10) * 10);
  const base = height - pad.b;
  const y = (v: number) => (base - ((v - low) / (high - low)) * (base - pad.t)).toFixed(1);
  const step = (width - pad.l) / points.length;
  const barW = Math.max(2, Math.min(14, step - 2));
  const marks = points.map((p, i) => {
    const x = pad.l + i * step + (step - barW) / 2;
    const tip = `<title>${escapeHtml(`${p.date}: middle ${p.median}, lowest ${p.min}, highest ${p.max} dBm`)}</title>`;
    return (
      `<g>${tip}<rect class="range" x="${x.toFixed(1)}" y="${y(p.max)}" width="${barW.toFixed(1)}" height="${Math.max(1, Number(y(p.min)) - Number(y(p.max))).toFixed(1)}"/>` +
      `<rect class="bar" x="${x.toFixed(1)}" y="${(Number(y(p.median)) - 1).toFixed(1)}" width="${barW.toFixed(1)}" height="2"/></g>`
    );
  });
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" role="img">`,
    ...[high, low].map((v) => `<line x1="${pad.l}" x2="${width}" y1="${y(v)}" y2="${y(v)}" class="tick"/><text x="${pad.l - 6}" y="${Number(y(v)) + 3}" text-anchor="end">${v}</text>`),
    ...marks,
    `<text x="${pad.l}" y="${height - 3}">${escapeHtml(points[0]!.date.slice(5))}</text>`,
    `<text x="${width}" y="${height - 3}" text-anchor="end">${escapeHtml(points.at(-1)!.date.slice(5))}</text>`,
    "</svg>",
  ].join("");
}

const CHECK_TEXT: Record<string, string> = {
  off: "off",
  waiting: "waiting for history",
  "low-traffic": "too little traffic to judge",
  ok: "ok",
  warning: "warning",
};

/** Open and past radio warnings. Empty while radioAlerts is off. */
export function warningsSection(warnings: RadioWarnings | undefined, nowS: number): string {
  if (!warnings?.enabled) return "";
  const time = (iso: string | undefined) => (iso ? `${iso.slice(0, 16).replace("T", " ")}` : "");
  const stale = !warnings.checkedAt || nowS - Date.parse(warnings.checkedAt) / 1000 > 1800;
  const open = warnings.open
    .map((w) => `<li><b>${escapeHtml(w.text)}</b> <span>since ${escapeHtml(time(w.since))} UTC</span></li>`)
    .join("");
  const past = warnings.past
    .slice(0, 5)
    .map((w) => `<li>${escapeHtml(w.text)} <span>${escapeHtml(time(w.since))} to ${escapeHtml(time(w.until))} UTC</span></li>`)
    .join("");
  const nodes = warnings.nodes.length ? ` · ${warnings.nodes.length} watched ${warnings.nodes.length === 1 ? "node" : "nodes"}` : "";
  return [
    `<div class="warn${open ? " open" : ""}"><div class="k">Radio warnings</div>`,
    open ? `<ul>${open}</ul>` : `<p>No open warning.</p>`,
    `<p class="note">Noise: ${CHECK_TEXT[warnings.checks.noise] ?? "-"} · reception: ${CHECK_TEXT[warnings.checks.reception] ?? "-"}${nodes}`,
    stale ? ` · last check ${warnings.checkedAt ? `${escapeHtml(time(warnings.checkedAt))} UTC` : "not yet"}` : "",
    `</p>`,
    past ? `<div class="k">Past warnings</div><ul class="past">${past}</ul>` : "",
    `</div>`,
  ].join("");
}

function accountSection(a: DashboardAccount, nowS: number): string {
  const gl = a.groupLog;
  const n = gl.perHour.length;
  const hourLabels = gl.perHour.map((_, i) => ((n - 1 - i) % 12 === 0 ? (i === n - 1 ? "now" : `-${n - 1 - i}h`) : ""));
  const hourTitles = gl.perHour.map((v, i) => `${n - 1 - i === 0 ? "this hour" : `${n - 1 - i} h ago`}: ${v}`);
  const order = ["0", "1", "2", "3", "4", "5", "6", "7", "flood"];
  const hopKeys = order.filter((k) => a.stations.byHops24h[k]);
  const hopVals = hopKeys.map((k) => a.stations.byHops24h[k]!);
  const hopLabels = hopKeys.map((k) => (k === "0" ? "direct" : k === "unknown" ? "?" : k));
  const rows = a.nodes
    .filter((x) => !x.self)
    .slice(0, MAX_TABLE_ROWS)
    .map(
      (x) =>
        `<tr><td class="name">${escapeHtml(x.name)}</td><td>${escapeHtml(x.role)}</td><td class="num">${ago(x.lastHeard, nowS)}</td><td class="num">${x.hopsAway === undefined ? "flood" : x.hopsAway}</td></tr>`,
    )
    .join("");
  const caption =
    gl.mode === "digest"
      ? `Group messages per hour, last ${escapeHtml(n)} h <span>log keeps ${escapeHtml(gl.retentionHours)} h · ${escapeHtml(gl.entries)} stored</span>`
      : "Group messages per hour <span>the group log is off</span>";
  const senders = gl.topSenders.length
    ? `<p class="note"><span class="k">Most active</span> ${gl.topSenders.map((t) => `${escapeHtml(t.name)} <b>${t.count}</b>`).join(" · ")}</p>`
    : "";
  const noise = svgNoise(a.stationHistory?.days ?? []);
  return [
    `<section><h2><span class="k">Account</span> ${escapeHtml(a.name || a.accountId)}${a.own ? ` <span class="k">Node</span> ${escapeHtml(a.own.name)}` : ""}</h2>`,
    warningsSection(a.warnings, nowS),
    `<dl class="ro">${tiles(a).map(([v, l, sub]) => `<div><dt>${escapeHtml(l)}</dt><dd>${readout(v)}${sub ? `<small class="sub">${escapeHtml(sub)}</small>` : ""}</dd></div>`).join("")}</dl>`,
    noise ? `<figure><figcaption>Noise floor per day, dBm <span>lowest, middle and highest</span></figcaption>${noise}</figure>` : "",
    `<figure><figcaption>${caption}</figcaption>${svgBars(gl.perHour, hourLabels, hourTitles)}</figure>`,
    senders,
    hopKeys.length
      ? `<figure><figcaption>Stations that advertised in 24 h, by hops on the stored path</figcaption>${svgBars(hopVals, hopLabels, hopKeys.map((k, i) => `${k === "0" ? "direct" : k}: ${hopVals[i]}`), 560, 110)}</figure>`
      : "",
    rows
      ? `<div class="tw"><table><thead><tr><th>Contact</th><th>Type</th><th class="num">Last advert</th><th class="num">Hops</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : `<p class="note">No adverts in the last 24 h.</p>`,
    `</section>`,
  ].join("");
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f6f3;--ink:#16181b;--muted:#5d6166;--rule:#d5d5cf;--cell:#fff;--series:#0f766e;--warn:#b42318;
--mono:ui-monospace,"SF Mono","JetBrains Mono",Menlo,Consolas,monospace;--sans:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
@media (prefers-color-scheme:dark){:root{--bg:#0e1114;--ink:#e2e5e7;--muted:#8d959e;--rule:#2a3037;--cell:#13171b;--series:#2dd4bf;--warn:#ff8a7a}}
*{box-sizing:border-box}
body{margin:0 auto;padding:14px;background:var(--bg);color:var(--ink);font:14px/1.45 var(--sans);max-width:680px}
header{border-bottom:2px solid var(--ink);padding-bottom:8px;margin-bottom:4px}
.kick,.k,dt,figcaption,th,.meta{font-family:var(--mono);text-transform:uppercase;letter-spacing:.06em;font-size:10.5px;color:var(--muted)}
h1{font-size:19px;line-height:1.2;margin:2px 0 4px;letter-spacing:-.01em}
.meta{text-transform:none;letter-spacing:0;font-size:11.5px}
h2{font-size:15px;font-weight:600;margin:22px 0 8px;padding-bottom:5px;border-bottom:1px solid var(--rule)}
h2 .k{margin-right:4px}h2 .k+*,h2 .k:not(:first-child){margin-left:10px}
.ro{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));background:var(--cell);border-top:1px solid var(--rule);border-left:1px solid var(--rule);margin:0}
.ro div{padding:7px 10px 8px;border-right:1px solid var(--rule);border-bottom:1px solid var(--rule)}
dt{line-height:1.3}dd{margin:3px 0 0;font:600 22px/1.1 var(--mono);font-variant-numeric:tabular-nums}
dd small{font-size:12px;font-weight:400;color:var(--muted);margin-left:3px}dd .sub{display:block;margin:3px 0 0;font-size:11px}
figure{margin:16px 0 0}figcaption{margin-bottom:4px}figcaption span{text-transform:none;letter-spacing:0;margin-left:6px}
svg text{fill:var(--muted);font:10px var(--mono)}svg .bar{fill:var(--series)}
svg .range{fill:var(--series);opacity:.3}
.warn{margin:12px 0;padding:8px 12px;background:var(--cell);border:1px solid var(--rule);border-left:4px solid var(--series)}
.warn.open{border-left-color:var(--warn)}.warn.open b{color:var(--warn)}.warn p{margin:4px 0 0}
.warn ul{margin:4px 0 6px;padding:0;list-style:none}.warn li{margin:3px 0}.warn span,.past{font-size:12px;color:var(--muted)}
svg .axis{stroke:var(--ink);stroke-width:1}svg .tick{stroke:var(--rule);stroke-dasharray:2 3}
.note{font-size:12px;color:var(--muted);margin:8px 0 0}.note b{color:var(--ink);font:600 12px var(--mono)}
.tw{overflow-x:auto;margin-top:14px;border-top:2px solid var(--ink)}
table{width:100%;border-collapse:collapse;font:12px/1.35 var(--mono);font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:5px 8px 5px 0;border-bottom:1px solid var(--rule);white-space:nowrap}
th{font-weight:600}.num{text-align:right}td.name{font-family:var(--sans);white-space:normal;min-width:9em}
.sn{font:11px var(--mono);color:var(--muted)}
footer{margin-top:22px;padding-top:7px;border-top:1px solid var(--rule);font:11px var(--mono);color:var(--muted)}
footer a{color:inherit}
@media (max-width:480px){body{padding:10px}.ro{grid-template-columns:1fr 1fr}dd{font-size:19px}svg text{font-size:16px}}
`;

/** Render the whole report. Pure: no I/O. The footer comes from snapshot.credit (absent when turned off). */
export function renderDashboardHtml(snapshot: DashboardSnapshot, title = "MeshCore stations"): string {
  const credit = snapshot.credit;
  const nowS = Math.floor(Date.parse(snapshot.generatedAt) / 1000);
  const when = snapshot.generatedAt.slice(0, 16).replace("T", " ");
  const body = snapshot.accounts.length
    ? snapshot.accounts.map((a) => accountSection(a, nowS)).join("")
    : `<p>No enabled account.</p>`;
  const foot = credit
    ? `<footer>Generated with <a href="${escapeHtml(credit.url)}">${escapeHtml(credit.plugin)}${credit.version ? ` v${escapeHtml(credit.version)}` : ""}</a> for OpenClaw by fintlp</footer>`
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><header><div class="kick">Station report</div><h1>${escapeHtml(title)}</h1><div class="meta">${escapeHtml(when)} UTC · state from the node, history from the group log · no positions, keys or message text</div></header>${body}${foot}</body></html>\n`;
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
