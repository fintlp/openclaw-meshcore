import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import entry from "../index.js";

// docs/FEATURES.md is an index of everything the plugin can do. These checks
// keep it complete and its pointers alive. This file is the same in
// openclaw-meshtastic and openclaw-meshcore.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file: string) => fs.readFileSync(path.join(repoRoot, file), "utf8");
const doc = read("docs/FEATURES.md");

const manifest = JSON.parse(read("openclaw.plugin.json")) as {
  channelConfigs: Record<string, { schema: { properties: Record<string, unknown> } }>;
};

/** Heading to anchor, the way GitHub does it. */
function anchors(markdown: string): string[] {
  return [...markdown.replace(/^```[\s\S]*?^```/gm, "").matchAll(/^#{1,6} (.+)$/gm)].map((match) =>
    match[1]!
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/ /g, "-"),
  );
}

/** The last cell of every table row, without header and separator lines. */
const testCells = doc
  .split("\n")
  .filter((line) => line.startsWith("| ") && !line.startsWith("| ---") && !line.startsWith("| Feature "))
  .map((line) => line.split(" | ").at(-1)!.replace(/ \|$/, ""));

const names = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);

describe("docs/FEATURES.md", () => {
  it("names every setting", () => {
    const settings = Object.values(manifest.channelConfigs).flatMap((channel) =>
      Object.keys(channel.schema.properties),
    );
    expect(settings.length).toBeGreaterThan(30);
    expect(settings.filter((key) => !new RegExp("`" + key + "[`:.]").test(doc))).toEqual([]);
  });

  it("names every owner command", () => {
    const commands: string[] = [];
    const api = new Proxy(
      {
        registrationMode: "full",
        runtime: {},
        registerCommand: (command: { name: string }) => commands.push(command.name),
      } as Record<string, unknown>,
      { get: (target, key) => (key in target ? target[key as string] : () => undefined) },
    );
    entry.register(api as unknown as Parameters<typeof entry.register>[0]);
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.filter((name) => !doc.includes("`/" + name + "`"))).toEqual([]);
    // Loads the whole channel module, which is slow on a busy CI runner.
  }, 30_000);

  it("names a test for every feature, and only tests that exist", () => {
    const runbook = read("radio-tests/RUNBOOK.md");
    expect(testCells.length).toBeGreaterThan(30);
    for (const cell of testCells) {
      const [offline, onAir = ""] = cell.split("on air:");
      expect(names(offline!).length, cell).toBeGreaterThan(0);
      for (const name of names(offline!)) {
        expect(fs.existsSync(path.join(repoRoot, "src", `${name}.test.ts`)), name).toBe(true);
      }
      for (const name of names(onAir)) {
        expect(runbook, name).toContain(`\n| ${name} |`);
      }
    }
  });

  it("links only to files and headings that exist", () => {
    for (const [, target] of doc.matchAll(/\]\(([^)]+)\)/g)) {
      const [file, anchor] = target!.split("#");
      const full = file ? path.join(repoRoot, "docs", file) : path.join(repoRoot, "docs/FEATURES.md");
      expect(fs.existsSync(full), target).toBe(true);
      if (anchor) expect(anchors(fs.readFileSync(full, "utf8")), target).toContain(anchor);
    }
  });
});
