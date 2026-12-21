import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "bundled-skills", "meshcore-operate", "station-map.py");
const hasPython = spawnSync("python3", ["--version"]).status === 0;
const NOW = Math.floor(Date.now() / 1000);

function contact(key: string, advName: string, lat: number, lon: number, extra: Record<string, unknown> = {}) {
  return { accountId: "default", publicKeyHex: key.repeat(32), advName, type: 1, lat, lon, lastAdvert: NOW - 600, outPathLen: 1, ...extra };
}

describe.skipIf(!hasPython)("station-map.py", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mc-map-"));
    const contacts = [
      contact("22", "<script>alert(1)</script>", 51.51, -0.11, { outPathLen: 0 }),
      contact("33", "Repeater", 51.49, -0.1, { type: 2 }),
      contact("44", "Old", 51.52, -0.14, { lastAdvert: NOW - 10 * 86400 }),
      contact("55", "Far away", 52.9, -0.12, { outPathLen: 255 }),
      contact("66", "No position", 0, 0),
      contact("77", "Other account", 51.5, -0.12, { accountId: "second" }),
    ];
    writeFileSync(join(dir, "meshcore-advert-contacts.json"), JSON.stringify({ version: 2, contacts }));
    writeFileSync(join(dir, "meshcore-node-status.json"), JSON.stringify({ name: "Gateway", pubkey: "11".repeat(32), position: { lat: 51.5, lon: -0.12 } }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (...args: string[]) =>
    spawnSync("python3", [SCRIPT, "--state", dir, "--out", join(dir, "map.html"), ...args], { encoding: "utf8" });

  it("draws an offline, escaped map for one account with the credit footer", () => {
    const r = run("--range", "4");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/MeshCore station map: 4 of 5 stations mapped/);
    const html = readFileSync(join(dir, "map.html"), "utf8");
    expect(statSync(join(dir, "map.html")).mode & 0o777).toBe(0o600);
    expect(html).not.toMatch(/<script|<img|<link|https?:\/\/(?!www\.w3\.org|github\.com\/fintlp\/openclaw-meshcore")/i);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("Other account");
    expect(html).not.toContain("22".repeat(32));
    expect(html).toContain("1 station(s) beyond 4.0 km");
    expect(html).toContain('<td class="num">1</td><td>companion</td>');
    expect(html).toMatch(/<footer>Generated with <a href="https:\/\/github\.com\/fintlp\/openclaw-meshcore">openclaw-meshcore v[\d.]+<\/a> for OpenClaw by fintlp<\/footer>/);
  });

  it("leaves the footer out with --no-footer", () => {
    expect(run("--no-footer").status).toBe(0);
    expect(readFileSync(join(dir, "map.html"), "utf8")).not.toContain("<footer");
  });

  it("centres a named account on its own gateway", () => {
    writeFileSync(join(dir, "meshcore-node-status.ops.json"), JSON.stringify({ name: "Ops gateway", pubkey: "88".repeat(32), position: { lat: 53.5, lon: -2.2 } }));
    const contacts = [contact("99", "Ops contact", 53.51, -2.19, { accountId: "ops" }), contact("22", "Default contact", 51.51, -0.11)];
    writeFileSync(join(dir, "meshcore-advert-contacts.json"), JSON.stringify({ version: 2, contacts }));
    const r = run("--account", "ops");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/1 of 1 stations mapped, 1 heard in 24 h, 0 direct, farthest 1\.3 km/);
    expect(readFileSync(join(dir, "map.html"), "utf8")).not.toContain("Default contact");
  });

  it("uses the gateway's receive time and keeps a contact whose clock runs ahead", () => {
    const contacts = [contact("22", "Ahead", 51.51, -0.11, { lastAdvert: NOW + 86400, lastHeardAt: 0 }), contact("33", "Heard", 51.49, -0.1, { lastAdvert: NOW - 9 * 86400, lastHeardAt: NOW - 60 })];
    writeFileSync(join(dir, "meshcore-advert-contacts.json"), JSON.stringify({ version: 2, contacts }));
    const r = run();
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/2 of 2 stations mapped, 1 heard in 24 h/);
  });

  it("rejects bad arguments and hostile files with a message, not a traceback", () => {
    for (const args of [["--range", "nan"], ["--range", "inf"], ["--rows", "-1"], ["--stale-days", "-3"]]) {
      const r = run(...args);
      expect(r.status).not.toBe(0);
      expect(r.stderr).not.toContain("Traceback");
    }
    writeFileSync(join(dir, "meshcore-advert-contacts.json"), "[".repeat(100_000) + "]".repeat(100_000));
    // Python builds differ: one refuses this nesting depth, another parses it. Both must end cleanly.
    const deep = run();
    expect(deep.signal).toBeNull();
    expect(deep.stderr).not.toContain("Traceback");
    if (deep.status !== 0) expect(deep.stderr).toContain("cannot read the station list");
    writeFileSync(join(dir, "meshcore-advert-contacts.json"), `{"contacts":[{"publicKeyHex":"ab","lat":1${"0".repeat(400)},"lon":1,"type":[1],"outPathLen":"x"}, 7, null]}`);
    expect(run().status).toBe(0);
  });

  describe("centre", () => {
    const noPosition = () =>
      writeFileSync(join(dir, "meshcore-node-status.json"), JSON.stringify({ name: "Gateway", pubkey: "11".repeat(32) }));
    const centreFile = () => join(dir, "meshcore-map-centre.json");

    it("uses the gateway's own position first, even with a saved centre", () => {
      expect(run("--set-center", "51.6,-0.12").status).toBe(0);
      const r = run();
      expect(r.stdout).toContain("centred on this gateway");
      expect(r.stdout).not.toContain("No centre known");
    });

    it("asks for a centre when the gateway has none, then uses the saved one", () => {
      noPosition();
      const first = run();
      expect(first.status).toBe(0);
      expect(first.stdout).toContain("centred on the median station");
      expect(first.stdout).toContain("--set-center LAT,LON");
      expect(run("--set-center", "51.5 -0.12").status).toBe(0);
      expect(statSync(centreFile()).mode & 0o777).toBe(0o600);
      const r = run();
      expect(r.stdout).toContain("centred on the saved position");
      expect(r.stdout).not.toContain("No centre known");
      expect(run("--clear-center").stdout).toContain("Saved centre deleted.");
      expect(readdirSync(dir)).not.toContain("meshcore-map-centre.json");
    });

    it("--center wins for one map, is not saved, and bad values fail cleanly", () => {
      expect(run("--center", "51.4,-0.12").stdout).toContain("centred on the given position");
      expect(readdirSync(dir)).not.toContain("meshcore-map-centre.json");
      for (const v of ["abc", "-91,0", "0,0", "1,2,3", "nan,1"]) {
        const r = run("--set-center", v);
        expect(r.status).not.toBe(0);
        expect(r.stderr).toContain("LAT,LON");
        expect(r.stderr).not.toContain("Traceback");
      }
    });
  });

  it("fails cleanly without a contact book", () => {
    rmSync(join(dir, "meshcore-advert-contacts.json"));
    const r = run();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("cannot read the station list");
  });
});

describe("bundled skills", () => {
  it("ship source only, no compiled bytecode", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..", "bundled-skills");
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [e.name, ...walk(join(d, e.name))] : [e.name]));
    expect(walk(root).filter((n) => n === "__pycache__" || n.endsWith(".pyc"))).toEqual([]);
  });
});
