#!/usr/bin/env python3
"""Relative station map from the plugin's local state. Zero airtime, no network.

Usage:
  python3 station-map.py [--state ~/.openclaw/state] [--account default]
                         [--range KM] [--stale-days 7] [--out FILE]
                         [--no-footer] [--title TEXT]
                         [--center LAT,LON | --set-center LAT,LON | --clear-center]

Draws every station with a known position around this gateway: distance rings,
bearings, age and position precision, as one static HTML file with inline SVG.
The centre is, in this order: --center, the gateway's own position from its
node book (its GPS or fixed position), a centre saved with --set-center, and
otherwise the median station (then a hint line asks for a centre). A saved
centre stays in a local file (mode 0600) and is never sent on air.
No map tiles, no JavaScript, no external requests, so it opens offline in any
browser. For a chat, send a screenshot (PNG) or PDF of it: OpenClaw does not
send .html files as attachments.
Prints a short text summary that fits a chat reply. The file is written with
mode 0600 and replaces the previous map.

The file shows station names and positions (your own included). Make it only
on the owner's explicit request, send it to the owner only, and never in reply
to a mesh DM session. Standard library only.
"""
import argparse, html, json, math, os, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
ESC = html.escape
M_PER_DEG_LAT = 110574  # metres per degree of latitude (mean)
M_PER_DEG_LON = 111320  # metres per degree of longitude at the equator


def package_info():
    """Plugin name and version from the package.json two levels up (bundled-skills/<skill>/).
    Without it (the skill folder copied elsewhere) the name comes from the folder."""
    for rel in (("..", "..", "package.json"), ("..", "package.json")):
        try:
            with open(os.path.join(HERE, *rel)) as f:
                pkg = json.load(f)
            name = str(pkg.get("name", "")).split("/")[-1]
            if name.startswith("openclaw-"):
                return name, str(pkg.get("version", ""))[:32]
        except (OSError, ValueError, RecursionError):
            continue
    skill = os.path.basename(HERE)
    if skill.endswith("-operate"):
        return "openclaw-" + skill[: -len("-operate")], ""
    return None, None


# ---------------------------------------------------------------- loaders

def text(v, limit=64):
    """Mesh-supplied text as a short string (escaped later, when written)."""
    return "" if v is None else str(v)[:limit]


def num(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    if isinstance(v, int):  # keep whole numbers whole (hops print as 1, not 1.0)
        return v if abs(v) < 10**15 else None  # a JSON integer with hundreds of digits
    return v if math.isfinite(v) else None


def account_file_id(raw):
    """The account id as the plugin writes it into file names: lower case, a-z 0-9 _ -."""
    norm = "".join(c if c.isascii() and (c.isalnum() or c in "_-") else "-" for c in raw.strip().lower()).strip("-")
    return norm[:64] or "default"


def load_meshtastic(state, account):
    fn = "meshtastic-nodes.json" if account == "default" else f"meshtastic-nodes.{account}.json"
    with open(os.path.join(state, fn)) as f:
        book = json.load(f)
    out = []
    for n in (book.get("nodes") if isinstance(book, dict) and isinstance(book.get("nodes"), list) else []):
        if not isinstance(n, dict):
            continue
        out.append({
            "name": text(n.get("name") or n.get("id") or "?"),
            "short": text(n.get("shortName"), 8),
            "self": n.get("self") is True,
            "lat": num(n.get("lat")), "lon": num(n.get("lon")),
            "last": num(n.get("lastHeard")) or 0,
            "precise": None if num(n.get("precisionBits")) is None else n["precisionBits"] >= 32,
            "hops": "MQTT" if n.get("viaMqtt") is True else num(n.get("hopsAway")),
            "role": text(n.get("role"), 24),
        })
    return "Meshtastic", out


MC_TYPES = {0: "unknown", 1: "companion", 2: "repeater", 3: "room server", 4: "sensor"}


def load_meshcore(state, account):
    with open(os.path.join(state, "meshcore-advert-contacts.json")) as f:
        book = json.load(f)
    rows = book.get("contacts") if isinstance(book, dict) else book
    rows = rows if isinstance(rows, list) else []
    try:
        status_file = "meshcore-node-status.json" if account == "default" else f"meshcore-node-status.{account}.json"
        with open(os.path.join(state, status_file)) as f:
            status = json.load(f)
    except (OSError, ValueError):
        status = {}
    if not isinstance(status, dict):
        status = {}
    out, seen = [], set()
    self_key = text(status.get("pubkey"), 128).lower()
    pos = status.get("position") if isinstance(status.get("position"), dict) else {}
    if pos.get("lat") or pos.get("lon"):
        out.append({"name": text(status.get("name") or "gateway"), "short": "", "self": True,
                    "lat": num(pos.get("lat")), "lon": num(pos.get("lon")), "last": int(time.time()),
                    "precise": True, "hops": None, "role": "gateway"})
    for r in rows:
        if not isinstance(r, dict):
            continue
        key = text(r.get("publicKeyHex"), 128).lower()
        if r.get("accountId", account) != account or not key or key in seen:
            continue
        seen.add(key)
        if self_key and (key.startswith(self_key) or self_key.startswith(key)):
            continue
        l = r.get("outPathLen")
        hops = None
        if isinstance(l, int) and (l & 0xFF) != 0xFF:
            hops = l & 63
        out.append({"name": text(r.get("advName") or key[:12]), "short": "", "self": False,
                    "lat": num(r.get("lat")), "lon": num(r.get("lon")), "last": num(r.get("lastHeardAt")) or num(r.get("lastAdvert")) or 0,
                    "precise": True, "hops": hops, "role": MC_TYPES.get(r.get("type") if isinstance(r.get("type"), int) else -1, "unknown")})
    return "MeshCore", out


# ---------------------------------------------------------------- geometry

def valid(n, now):
    lat, lon = n.get("lat"), n.get("lon")
    if not isinstance(lat, (int, float)) or not isinstance(lon, (int, float)):
        return False
    return not ((lat == 0 and lon == 0) or not (-90 <= lat <= 90 and -180 <= lon <= 180))


def nice_step(x):
    """Smallest 1/2/5 x 10^n that is >= x."""
    if x <= 0:
        return 1.0
    e = 10 ** math.floor(math.log10(x))
    for m in (1, 2, 5, 10):
        if m * e >= x:
            return m * e
    return 10 * e


def km_text(d):
    return f"{d:.1f}" if d < 10 else f"{d:.0f}"


def age_text(s):
    if s is None:
        return "-"
    for unit, n in (("d", 86400), ("h", 3600), ("min", 60)):
        if s >= n:
            return f"{s // n:.0f} {unit}"
    return "now"


def star(cx, cy, r):
    pts = []
    for i in range(10):
        rr = r if i % 2 == 0 else r * 0.45
        a = -math.pi / 2 + i * math.pi / 5
        pts.append(f"{cx + rr * math.cos(a):.1f},{cy + rr * math.sin(a):.1f}")
    return f'<polygon class="gw" points="{" ".join(pts)}"/>'


def marker(n, x, y):
    cls = n["cls"]
    tip = f'<title>{ESC(n["name"])} · {km_text(n["dist"])} km {n["brg"]:03.0f}° · heard {age_text(n["age"])}</title>'
    if n["precise"] is False:  # reduced precision: the position is an area
        s = 5.5
        shape = f'<polygon class="m {cls}" points="{x:.1f},{y - s:.1f} {x + s:.1f},{y + s * 0.8:.1f} {x - s:.1f},{y + s * 0.8:.1f}">{tip}</polygon>'
    elif n["precise"] is None:
        shape = f'<rect class="m {cls}" x="{x - 4:.1f}" y="{y - 4:.1f}" width="8" height="8">{tip}</rect>'
    else:
        shape = f'<circle class="m {cls}" cx="{x:.1f}" cy="{y:.1f}" r="4.5">{tip}</circle>'
    ring = f'<circle class="direct" cx="{x:.1f}" cy="{y:.1f}" r="8.5"/>' if n["hops"] == 0 else ""
    return ring + shape


# ---------------------------------------------------------------- page

STYLE = """
:root{color-scheme:light dark;--bg:#f6f6f3;--ink:#16181b;--muted:#5d6166;--rule:#d5d5cf;--cell:#fff;--series:#0f766e;--old:#9aa0a6;
--mono:ui-monospace,"SF Mono","JetBrains Mono",Menlo,Consolas,monospace;--sans:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
@media (prefers-color-scheme:dark){:root{--bg:#0e1114;--ink:#e2e5e7;--muted:#8d959e;--rule:#2a3037;--cell:#13171b;--series:#2dd4bf;--old:#5b636b}}
*{box-sizing:border-box}
body{margin:0 auto;padding:14px;background:var(--bg);color:var(--ink);font:14px/1.45 var(--sans);max-width:720px}
header{border-bottom:2px solid var(--ink);padding-bottom:8px;margin-bottom:12px}
.kick,.k,figcaption,th,.meta,.lg{font-family:var(--mono);text-transform:uppercase;letter-spacing:.06em;font-size:10.5px;color:var(--muted)}
h1{font-size:19px;line-height:1.2;margin:2px 0 4px}
.meta{text-transform:none;letter-spacing:0;font-size:11.5px}
.ro{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));background:var(--cell);border-top:1px solid var(--rule);border-left:1px solid var(--rule);margin:0 0 12px}
.ro div{padding:7px 10px 8px;border-right:1px solid var(--rule);border-bottom:1px solid var(--rule)}
.ro b{display:block;margin-top:3px;font:600 20px/1.1 var(--mono)}
.map{background:var(--cell);border:1px solid var(--rule)}
svg{display:block;width:100%;height:auto}
svg text{fill:var(--muted);font:11px var(--mono)}
svg .ring{fill:none;stroke:var(--rule);stroke-dasharray:2 3}svg .edge{fill:none;stroke:var(--ink);stroke-width:1}
svg .axis{stroke:var(--rule)}svg .tick{stroke:var(--muted)}
svg .m{stroke:var(--cell);stroke-width:1}svg .fresh{fill:var(--series)}svg .day{fill:var(--series);fill-opacity:.5}
svg .old{fill:none;stroke:var(--old);stroke-width:1.5}
svg .direct{fill:none;stroke:var(--ink);stroke-width:1.2}
svg .gw{fill:var(--ink);stroke:var(--cell);stroke-width:1}
svg .lbl{fill:var(--ink);font-size:11px}svg .far{fill:var(--muted)}
.lg{display:flex;flex-wrap:wrap;gap:6px 16px;margin:8px 0 0;text-transform:none;letter-spacing:0;font-size:11.5px}
.lg svg{display:inline-block;width:14px;height:14px;vertical-align:-3px;margin-right:4px}
.tw{overflow-x:auto;margin-top:16px;border-top:2px solid var(--ink)}
table{width:100%;border-collapse:collapse;font:12px/1.35 var(--mono);font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:5px 8px 5px 0;border-bottom:1px solid var(--rule);white-space:nowrap}
th{font-weight:600}.num{text-align:right}td.name{font-family:var(--sans);white-space:normal;min-width:9em}
.note{font-size:12px;color:var(--muted);margin:8px 0 0}
footer{margin-top:22px;padding-top:7px;border-top:1px solid var(--rule);font:11px var(--mono);color:var(--muted)}
footer a{color:inherit}
@media (max-width:480px){body{padding:10px}.map svg text{font-size:26px}.map svg .lbl{font-size:26px}.ro{grid-template-columns:1fr 1fr}}
"""

LEGEND = """<div class="lg">
<span><svg viewBox="0 0 14 14"><polygon class="gw" points="7,1 8.6,5.2 13,5.4 9.5,8.2 10.8,12.6 7,10 3.2,12.6 4.5,8.2 1,5.4 5.4,5.2"/></svg>this gateway</span>
<span><svg viewBox="0 0 14 14"><circle class="m fresh" cx="7" cy="7" r="4.5"/></svg>heard &le; 1 h</span>
<span><svg viewBox="0 0 14 14"><circle class="m day" cx="7" cy="7" r="4.5"/></svg>&le; 24 h</span>
<span><svg viewBox="0 0 14 14"><circle class="m old" cx="7" cy="7" r="4"/></svg>older</span>
<span><svg viewBox="0 0 14 14"><circle class="direct" cx="7" cy="7" r="6"/><circle class="m fresh" cx="7" cy="7" r="3"/></svg>direct (0 hops)</span>
<span><svg viewBox="0 0 14 14"><polygon class="m fresh" points="7,1.5 12.5,11.5 1.5,11.5"/></svg>reduced precision</span>
<span><svg viewBox="0 0 14 14"><rect class="m fresh" x="3" y="3" width="8" height="8"/></svg>precision unknown</span>
</div>"""


def parse_centre(raw):
    """'LAT,LON' (comma, space or both) as two floats, or None if not a usable position."""
    parts = [p for p in str(raw).replace(",", " ").split() if p]
    if len(parts) != 2:
        return None
    try:
        lat, lon = float(parts[0]), float(parts[1])
    except ValueError:
        return None
    if not (math.isfinite(lat) and math.isfinite(lon)) or not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return None
    if lat == 0 and lon == 0:
        return None
    return lat, lon


def centre_file(state, proto, account):
    base = f"{proto.lower()}-map-centre"
    return os.path.join(state, f"{base}.json" if account == "default" else f"{base}.{account}.json")


def load_centre(path):
    """The saved centre, or None. A missing or broken file counts as no centre."""
    try:
        with open(path) as f:
            d = json.load(f)
    except (OSError, ValueError, RecursionError):
        return None
    if not isinstance(d, dict) or isinstance(d.get("lat"), bool) or isinstance(d.get("lon"), bool):
        return None
    if not isinstance(d.get("lat"), (int, float)) or not isinstance(d.get("lon"), (int, float)):
        return None
    return parse_centre(f"{d['lat']},{d['lon']}")


def write_private(path, data):
    """Fresh temp file (never through an existing file or link), mode 0600, then replace."""
    tmp = f"{path}.{os.getpid()}.{os.urandom(6).hex()}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(data)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def build(proto, nodes, args, now, fixed=None):
    size, pad = 720, 54
    c = size / 2
    rmax = c - pad
    me = next((n for n in nodes if n["self"] and valid(n, now)), None)
    placed = [n for n in nodes if not n["self"] and valid(n, now)]
    hint = ""
    if fixed and fixed[2] == "arg":
        lat0, lon0, centre = fixed[0], fixed[1], "the given position"
    elif me:
        lat0, lon0, centre = me["lat"], me["lon"], "this gateway"
    elif fixed:
        lat0, lon0, centre = fixed[0], fixed[1], "the saved position"
    elif placed:
        lat0 = sorted(n["lat"] for n in placed)[len(placed) // 2]
        lon0 = sorted(n["lon"] for n in placed)[len(placed) // 2]
        centre = "the median station (the gateway has no position)"
        hint = ("No centre known: the gateway reports no position and none is saved, so distances count from "
                "the median station. Ask the owner for a centre and run again with --set-center LAT,LON.")
    else:
        lat0 = lon0 = 0.0
        centre = "-"
    kx = M_PER_DEG_LON / 1000 * math.cos(math.radians(lat0))
    for n in placed:
        dlon = (n["lon"] - lon0 + 540) % 360 - 180  # shortest way across the 180th meridian
        e, no = dlon * kx, (n["lat"] - lat0) * M_PER_DEG_LAT / 1000
        n["dist"] = math.hypot(e, no)
        n["brg"] = (math.degrees(math.atan2(e, no)) + 360) % 360
        n["e"], n["n"] = e, no
        # A time more than 5 minutes ahead (a wrong node clock) counts as unknown.
        n["age"] = max(0, now - n["last"]) if n["last"] and n["last"] <= now + 300 else None
        a = n["age"]
        n["cls"] = "fresh" if a is not None and a <= 3600 else "day" if a is not None and a <= 86400 else "old"
    recent = sorted(n["dist"] for n in placed if n["age"] is not None and n["age"] <= args.stale_days * 86400) or \
        sorted(n["dist"] for n in placed)
    if args.range:
        step = nice_step(args.range / 4)
    else:
        p80 = recent[int(len(recent) * 0.8) - 1] if len(recent) >= 5 else (recent[-1] if recent else 1)
        step = nice_step(max(p80, 0.5) / 4)
    R = 4 * step
    scale = rmax / R

    svg = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" role="img" aria-label="Stations around {ESC(centre)}">']
    for i in range(1, 5):
        r = i * step * scale
        svg.append(f'<circle class="{"edge" if i == 4 else "ring"}" cx="{c}" cy="{c}" r="{r:.1f}"/>')
        svg.append(f'<text x="{c + 5:.1f}" y="{c - r + 4:.1f}" dominant-baseline="hanging">{km_text(i * step)} km</text>')
    svg.append(f'<line class="axis" x1="{c - rmax}" y1="{c}" x2="{c + rmax}" y2="{c}"/><line class="axis" x1="{c}" y1="{c - rmax}" x2="{c}" y2="{c + rmax}"/>')
    for deg in range(0, 360, 30):
        a = math.radians(deg)
        x1, y1 = c + rmax * math.sin(a), c - rmax * math.cos(a)
        x2, y2 = c + (rmax + 6) * math.sin(a), c - (rmax + 6) * math.cos(a)
        svg.append(f'<line class="tick" x1="{x1:.1f}" y1="{y1:.1f}" x2="{x2:.1f}" y2="{y2:.1f}"/>')
        lab = {0: "N", 90: "E", 180: "S", 270: "W"}.get(deg, f"{deg:03d}")
        xt, yt = c + (rmax + 20) * math.sin(a), c - (rmax + 20) * math.cos(a) + 4
        svg.append(f'<text x="{xt:.1f}" y="{yt:.1f}" text-anchor="middle">{lab}</text>')

    inside = [n for n in placed if n["dist"] <= R]
    beyond = sorted((n for n in placed if n["dist"] > R), key=lambda n: n["dist"])
    for n in beyond:  # chevron on the edge ring, pointing outward
        a = math.radians(n["brg"])
        ux, uy = math.sin(a), -math.cos(a)  # outward unit vector (screen y grows down)
        px, py = -uy, ux  # perpendicular
        tip = (c + (rmax + 5) * ux, c + (rmax + 5) * uy)
        bx, by = c + (rmax - 5) * ux, c + (rmax - 5) * uy
        pts = f"{tip[0]:.1f},{tip[1]:.1f} {bx + 4.5 * px:.1f},{by + 4.5 * py:.1f} {bx - 4.5 * px:.1f},{by - 4.5 * py:.1f}"
        svg.append(f'<polygon class="m {n["cls"]}" points="{pts}"><title>{ESC(n["name"])} · {km_text(n["dist"])} km {n["brg"]:03.0f}° (beyond the map)</title></polygon>')
    order = {"old": 0, "day": 1, "fresh": 2}
    labels = []
    for n in sorted(inside, key=lambda n: order[n["cls"]]):
        x, y = c + n["e"] * scale, c - n["n"] * scale
        svg.append(marker(n, x, y))
        if n["hops"] == 0:
            labels.append((x, y, n["short"] or n["name"][:14]))
    for x, y, t in labels:
        svg.append(f'<text class="lbl" x="{x + 11:.1f}" y="{y + 4:.1f}">{ESC(t)}</text>')
    if me or fixed:
        svg.append(star(c, c, 9))
    svg.append("</svg>")

    fresh24 = sum(1 for n in placed if n["age"] is not None and n["age"] <= 86400)
    direct = sum(1 for n in placed if n["hops"] == 0)
    far = max((n["dist"] for n in placed), default=0)
    tiles = [(len(placed), "stations mapped"), (fresh24, "heard 24 h"), (direct, "direct"),
             (f"{km_text(far)} km", "farthest"), (f"{km_text(step)} km", "ring step")]
    rows = "".join(
        f'<tr><td class="name">{ESC(n["name"])}</td><td class="num">{km_text(n["dist"])}</td><td class="num">{n["brg"]:03.0f}</td>'
        f'<td class="num">{age_text(n["age"])}</td><td class="num">{"-" if n["hops"] is None else ESC(str(n["hops"]))}</td><td>{ESC(n["role"])}</td></tr>'
        for n in sorted(placed, key=lambda n: n["dist"])[: args.rows])
    total = len([n for n in nodes if not n["self"]])
    when = time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(now))
    title = args.title or f"{proto} station map"
    name, version = package_info()
    foot = ""
    if not args.no_footer and name:
        url = f"https://github.com/fintlp/{name}"
        foot = (f'<footer>Generated with <a href="{ESC(url)}">{ESC(name)}{" v" + ESC(version) if version else ""}</a>'
                f' for OpenClaw by fintlp</footer>')
    page = (
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:\">"
        f"<title>{ESC(title)}</title><style>{STYLE}</style></head><body>"
        f'<header><div class="kick">Relative station map</div><h1>{ESC(title)}</h1>'
        f'<div class="meta">{when} · centred on {ESC(centre)} · north up · positions as the stations report them · no map tiles, offline</div></header>'
        f'<div class="ro">{"".join(f"<div><span class=k>{ESC(l)}</span><b>{ESC(str(v))}</b></div>" for v, l in tiles)}</div>'
        f'<div class="map">{"".join(svg)}</div>{LEGEND}'
        + (f'<p class="note">{len(beyond)} station(s) beyond {km_text(R)} km are marked on the edge ring.</p>' if beyond else "")
        + f'<p class="note">{total - len(placed)} of {total} stations have no usable position and are not shown.</p>'
        + f'<div class="tw"><table><thead><tr><th>Station</th><th class="num">km</th><th class="num">Brg</th><th class="num">Heard</th><th class="num">Hops</th><th>Role</th></tr></thead><tbody>{rows}</tbody></table></div>'
        + (f'<p class="note">Nearest {args.rows} of {len(placed)} shown.</p>' if len(placed) > args.rows else "")
        + f"{foot}</body></html>\n"
    )
    summary = (f"{title}: {len(placed)} of {total} stations mapped, {fresh24} heard in 24 h, {direct} direct, "
               f"farthest {km_text(far)} km, rings every {km_text(step)} km, centred on {centre}")
    return page, summary, hint


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--state", default=os.path.expanduser("~/.openclaw/state"))
    ap.add_argument("--account", default="default")
    ap.add_argument("--range", type=float, default=0, help="map radius in km (default: fits 80%% of recent stations)")
    ap.add_argument("--stale-days", type=float, default=7)
    ap.add_argument("--rows", type=int, default=40, help="table rows (nearest first)")
    ap.add_argument("--out", default="", help="default: <state>/reports/<plugin>-map.html")
    ap.add_argument("--title", default="")
    ap.add_argument("--no-footer", action="store_true", help="leave out the credit line (reportFooter: false)")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--center", default="", metavar="LAT,LON", help="centre for this map only")
    g.add_argument("--set-center", default="", metavar="LAT,LON",
                   help="save a centre for when the gateway reports no position (local file, 0600)")
    g.add_argument("--clear-center", action="store_true", help="delete the saved centre")
    args = ap.parse_args()
    fixed_arg = None
    for opt in ("center", "set_center"):
        raw = getattr(args, opt)
        if raw:
            fixed_arg = parse_centre(raw)
            if not fixed_arg:
                sys.exit(f"--{opt.replace('_', '-')} needs LAT,LON in decimal degrees, e.g. 51.5007,-0.1246")
    for name in ("range", "stale_days"):
        v = getattr(args, name)
        if not math.isfinite(v) or v < 0 or v > 40000:
            sys.exit(f"--{name.replace('_', '-')} must be a number from 0 to 40000")
    if not 1 <= args.rows <= 500:
        sys.exit("--rows must be from 1 to 500")
    args.title = args.title[:120]
    args.account = account_file_id(args.account)
    loader = load_meshcore if os.path.basename(HERE).startswith("meshcore") else load_meshtastic
    try:
        proto, nodes = loader(args.state, args.account)
    except (OSError, ValueError, RecursionError, OverflowError) as e:
        sys.exit(f"cannot read the station list: {type(e).__name__}: {str(e)[:200]}")
    cfile = centre_file(args.state, proto, args.account)
    try:
        if args.clear_center:
            try:
                os.unlink(cfile)
                print("Saved centre deleted.")
            except FileNotFoundError:
                print("No saved centre.")
        elif args.set_center:
            write_private(cfile, json.dumps({"lat": fixed_arg[0], "lon": fixed_arg[1]}) + "\n")
            print(f"Centre saved to {cfile} (used when the gateway reports no position).")
    except OSError as e:
        sys.exit(f"cannot save the centre: {e}")
    if args.center:
        fixed = (fixed_arg[0], fixed_arg[1], "arg")
    else:
        saved = load_centre(cfile)
        fixed = (saved[0], saved[1], "saved") if saved else None
    page, summary, hint = build(proto, nodes, args, int(time.time()), fixed)
    try:
        if not args.out:
            reports = os.path.join(args.state, "reports")
            os.makedirs(reports, mode=0o700, exist_ok=True)
            args.out = os.path.join(reports, f"{proto.lower()}-map.html")
        write_private(args.out, page)
    except OSError as e:
        sys.exit(f"cannot write the map: {e}")
    print(summary)
    print(f"Map written to {args.out}")
    if hint:
        print(hint)


if __name__ == "__main__":
    main()
