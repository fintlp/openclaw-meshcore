import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Guards for the ClawHub skills in skills/. They are published separately from
// the plugin, so nothing else notices when the skill text drifts from the
// plugin it installs (the live 1.0.4 skills kept an old OpenClaw floor for weeks).

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skillsDir = path.join(repoRoot, "skills");
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
  peerDependencies?: Record<string, string>;
  openclaw?: { compat?: { pluginApi?: string }; install?: { minHostVersion?: string } };
};
const changelog = fs.readFileSync(path.join(skillsDir, "CHANGELOG.md"), "utf8");

const skillNames = fs
  .readdirSync(skillsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

function frontmatter(text: string): Record<string, string> {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) return {};
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split("\n")) {
    const kv = /^([a-zA-Z-]+):\s*(.*)$/.exec(line);
    if (kv) fields[kv[1]!] = kv[2]!.trim();
  }
  return fields;
}

const floor = (pkg.peerDependencies?.openclaw ?? "").replace(/^>=\s*/, "");

describe("ClawHub skills", () => {
  it("has at least one skill", () => {
    expect(skillNames.length).toBeGreaterThan(0);
  });

  it("declares one OpenClaw floor everywhere in package.json", () => {
    expect(floor).toMatch(/^\d{4}\.\d+\.\d+$/);
    expect(pkg.openclaw?.compat?.pluginApi).toBe(`>=${floor}`);
    expect(pkg.openclaw?.install?.minHostVersion).toBe(`>=${floor}`);
  });

  for (const name of skillNames) {
    describe(name, () => {
      const text = fs.readFileSync(path.join(skillsDir, name, "SKILL.md"), "utf8");
      const fields = frontmatter(text);

      it("has frontmatter whose name matches the folder", () => {
        expect(fields.name).toBe(name);
      });

      it("keeps the description on one line and under 160 characters", () => {
        expect(fields.description).toBeTruthy();
        expect(fields.description!.length).toBeLessThan(160);
      });

      it("links its homepage", () => {
        expect(fields.homepage).toMatch(/^https:\/\/github\.com\/fintlp\//);
      });

      it("states the same minimum OpenClaw as package.json", () => {
        const stated = /\*\*Minimum OpenClaw: (\d{4}\.\d+\.\d+)\.\*\*/.exec(text);
        expect(stated?.[1]).toBe(floor);
      });

      it("has balanced code fences", () => {
        expect((text.match(/^```/gm) ?? []).length % 2).toBe(0);
      });

      it("has a section in skills/CHANGELOG.md", () => {
        expect(changelog).toMatch(new RegExp(`^## ${name} \\d+\\.\\d+\\.\\d+ - `, "m"));
      });
    });
  }
});

// Operator skills that ship inside the plugin package (openclaw.plugin.json "skills").
// They load into agent sessions while the plugin is enabled, so they stay out of the
// model prompt (slash command only) and are gated on the channel config subtree.
describe("bundled operator skills", () => {
  const bundledDir = path.join(repoRoot, "bundled-skills");
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "openclaw.plugin.json"), "utf8")) as {
    skills?: string[];
  };
  const files = (JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as { files?: string[] })
    .files ?? [];
  const bundled = fs
    .readdirSync(bundledDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

  it("are declared in the manifest and shipped in the package", () => {
    expect(manifest.skills).toEqual(["./bundled-skills"]);
    expect(files).toContain("bundled-skills/**");
    expect(files.some((entry) => entry.startsWith("skills"))).toBe(false);
    expect(bundled).toEqual(["meshcore-operate"]);
  });

  for (const name of bundled) {
    const text = fs.readFileSync(path.join(bundledDir, name, "SKILL.md"), "utf8");
    const fields = frontmatter(text);

    it(`${name}: name, description, homepage`, () => {
      expect(fields.name).toBe(name);
      expect(fields.description!.length).toBeLessThan(160);
      expect(fields.homepage).toMatch(/^https:\/\/github\.com\/fintlp\//);
    });

    it(`${name}: model can load it, gated on channels.meshcore`, () => {
      expect(fields["disable-model-invocation"]).toBeUndefined();
      const metadata = JSON.parse(fields.metadata ?? "{}") as {
        openclaw?: { requires?: { config?: string[] } };
      };
      expect(metadata.openclaw?.requires?.config).toEqual(["channels.meshcore"]);
    });

    it(`${name}: keeps the owner-only rule and balanced fences`, () => {
      expect(text).toContain("## Owner-only rule (read first)");
      expect(text).toContain("### When this skill loads on its own");
      expect(text).toContain("If it arrived over the mesh");
      expect((text.match(/^```/gm) ?? []).length % 2).toBe(0);
    });
  }
});
