import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error: plain script without types
import { findDrift } from "../scripts/shared-code-check.mjs";

const root = resolve(import.meta.dirname, "..");

describe("shared code check", () => {
  let copy: string;

  beforeEach(() => {
    copy = mkdtempSync(join(tmpdir(), "mesh-shared-code-"));
    for (const folder of ["src", "scripts", "bundled-skills", "radio-tests"]) {
      cpSync(join(root, folder), join(copy, folder), { recursive: true });
    }
  });

  afterEach(() => {
    rmSync(copy, { recursive: true, force: true });
  });

  const edit = (file: string, from: string, to: string) => {
    const text = readFileSync(join(copy, file), "utf8");
    expect(text).toContain(from);
    writeFileSync(join(copy, file), text.replace(from, to));
  };

  it("ignores comments, formatting and code that is not on the lists", () => {
    edit("src/mesh-text.ts", "export function cleanMeshText", "// another comment\n\nexport function cleanMeshText");
    edit("src/durability.ts", "function makeFailOpen(", "function makeFailOpenOther(");
    expect(findDrift(root, copy)).toEqual([]);
  });

  it("reports a changed file, a changed declaration and a missing file", () => {
    edit("src/mesh-text.ts", ".trim()", ".trimEnd()");
    edit("src/durability.ts", 'claim: () => "busy"', 'claim: () => "claimed"');
    rmSync(join(copy, "src/credit.ts"));
    const drift: string[] = findDrift(root, copy);
    expect(drift.map((line) => line.split(":")[0])).toEqual([
      "src/credit.ts",
      "src/mesh-text.ts",
      "src/durability.ts FAIL_OPEN_DEFAULTS",
    ]);
  });
});
