/**
 * Install-layout guard (#103): installs the packed tarball the way OpenClaw
 * installs a ClawHub plugin and fails if a native package carries, in its own
 * node_modules, a dependency that sits next to the package that needs it.
 *
 * Why this exists: OpenClaw 2026.12.x copies every native package into a
 * "native capture" and rebuilds its dependencies from each package.json, so a
 * nested sibling pair (here @serialport/parser-readline 12.0.0 next to
 * @serialport/parser-delimiter 12.0.0 under @serialport/bindings-cpp) ends up
 * in a different place in the capture. `openclaw doctor --fix` then fails with
 * ENOENT (upstream openclaw/openclaw#207718). The fix is an npm override that
 * moves bindings-cpp to 13.0.1; this test keeps a dependency bump from
 * bringing the bad layout back.
 *
 * Needs the npm registry (or a warm npm cache).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";

type PackageJson = {
  name?: string;
  gypfile?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

function readPackageJson(dir: string): PackageJson | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PackageJson;
  } catch {
    return undefined;
  }
}

/** Package directories directly inside a node_modules folder, scopes expanded. */
function packagesIn(nodeModules: string): { name: string; dir: string }[] {
  if (!existsSync(nodeModules)) return [];
  const out: { name: string; dir: string }[] = [];
  for (const entry of readdirSync(nodeModules, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    if (entry.name.startsWith("@")) {
      const scopeDir = join(nodeModules, entry.name);
      for (const inner of readdirSync(scopeDir, { withFileTypes: true })) {
        if (inner.isDirectory()) {
          out.push({ name: `${entry.name}/${inner.name}`, dir: join(scopeDir, inner.name) });
        }
      }
    } else {
      out.push({ name: entry.name, dir: join(nodeModules, entry.name) });
    }
  }
  return out;
}

function isNativePackage(dir: string, pkg: PackageJson): boolean {
  return (
    pkg.gypfile === true ||
    existsSync(join(dir, "binding.gyp")) ||
    existsSync(join(dir, "prebuilds"))
  );
}

/**
 * Every native package whose own node_modules holds a package A together with
 * one of A's dependencies as A's sibling. Returns readable findings, empty when
 * the layout is safe for OpenClaw's native capture.
 */
export function findNativeNestedSiblings(installRoot: string): string[] {
  const findings: string[] = [];
  const walk = (nodeModules: string): void => {
    for (const { dir } of packagesIn(nodeModules)) {
      const pkg = readPackageJson(dir);
      if (!pkg) continue;
      const ownModules = join(dir, "node_modules");
      if (isNativePackage(dir, pkg)) {
        for (const nested of packagesIn(ownModules)) {
          const nestedPkg = readPackageJson(nested.dir);
          if (!nestedPkg) continue;
          const deps = Object.keys({
            ...nestedPkg.dependencies,
            ...nestedPkg.optionalDependencies,
          });
          for (const dep of deps) {
            if (existsSync(join(ownModules, dep, "package.json"))) {
              findings.push(
                `${relative(installRoot, dir)}: nested ${nested.name} needs ${dep}, which sits next to it`,
              );
            }
          }
        }
      }
      walk(ownModules);
    }
  };
  walk(join(installRoot, "node_modules"));
  return findings;
}

function writePackage(dir: string, pkg: PackageJson & { name: string; version?: string }): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.0.0", ...pkg }));
}

/**
 * Environment for npm child processes. Drops what `npm test` / `npx` inject
 * (a local_prefix pointing at this repo would redirect the scratch install
 * into the repo) and removes node_modules/.bin from PATH, so `npm` is the
 * runtime's own npm, as OpenClaw uses it, not the npm 12 that the openclaw
 * devDependency brings along.
 */
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const lower = key.toLowerCase();
    if (
      lower.startsWith("npm_package_") ||
      lower.startsWith("npm_lifecycle_") ||
      lower === "npm_command" ||
      lower === "npm_config_local_prefix" ||
      lower === "npm_config_call" ||
      lower === "npm_execpath" ||
      lower === "npm_node_execpath" ||
      lower === "init_cwd"
    ) {
      continue;
    }
    env[key] = value;
  }
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  env[pathKey] = (env[pathKey] ?? "")
    .split(delimiter)
    .filter((entry) => !/node_modules[\\/]\.bin$/.test(entry))
    .join(delimiter);
  return env;
}

/** Packs the repo and unpacks it into a fresh scratch folder; returns the package root. */
function packAndUnpack(prefix: string): string {
  const work = mkdtempSync(join(tmpdir(), prefix));
  execFileSync(NPM, ["pack", "--ignore-scripts", "--pack-destination", work], {
    cwd: REPO_ROOT,
    env: childEnv(),
    stdio: "pipe",
  });
  const tarballs = readdirSync(work).filter((name) => name.endsWith(".tgz"));
  expect(tarballs).toHaveLength(1);
  execFileSync("tar", ["-xzf", join(work, tarballs[0]), "-C", work], { env: childEnv() });
  const installRoot = join(work, "package");
  // Same steps as OpenClaw's plugin installer (src/infra/install-package-dir.ts
  // in 2026.12.3): drop devDependencies, then install with the plugin folder
  // as the npm root.
  const manifest = readPackageJson(installRoot)!;
  delete manifest.devDependencies;
  writeFileSync(join(installRoot, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return installRoot;
}

const OPENCLAW_INSTALL_ARGS = [
  "install",
  "--omit=dev",
  "--loglevel=error",
  "--ignore-scripts",
  "--workspaces=false",
  "--no-audit",
  "--no-fund",
  "--prefer-offline",
];

function expectSafeLayout(installRoot: string): void {
  expect(existsSync(join(installRoot, "node_modules", "@serialport", "bindings-cpp"))).toBe(true);
  expect(findNativeNestedSiblings(installRoot)).toEqual([]);
  expect(
    existsSync(join(installRoot, "node_modules", "@serialport", "bindings-cpp", "node_modules", "@serialport")),
  ).toBe(false);
}

describe("install layout checker", () => {
  it("flags a native package that nests a dependency next to its dependent", () => {
    const root = mkdtempSync(join(tmpdir(), "meshcore-layout-bad-"));
    const native = join(root, "node_modules", "@serialport", "bindings-cpp");
    writePackage(native, { name: "@serialport/bindings-cpp", gypfile: true });
    writePackage(join(native, "node_modules", "@serialport", "parser-readline"), {
      name: "@serialport/parser-readline",
      dependencies: { "@serialport/parser-delimiter": "12.0.0" },
    });
    writePackage(join(native, "node_modules", "@serialport", "parser-delimiter"), {
      name: "@serialport/parser-delimiter",
    });
    expect(findNativeNestedSiblings(root)).toEqual([
      "node_modules/@serialport/bindings-cpp: nested @serialport/parser-readline needs @serialport/parser-delimiter, which sits next to it",
    ]);
  });

  it("accepts the dependency nested under its dependent, and no nesting at all", () => {
    const root = mkdtempSync(join(tmpdir(), "meshcore-layout-good-"));
    const native = join(root, "node_modules", "@serialport", "bindings-cpp");
    writePackage(native, { name: "@serialport/bindings-cpp", gypfile: true });
    const readline = join(native, "node_modules", "@serialport", "parser-readline");
    writePackage(readline, {
      name: "@serialport/parser-readline",
      dependencies: { "@serialport/parser-delimiter": "12.0.0" },
    });
    writePackage(join(readline, "node_modules", "@serialport", "parser-delimiter"), {
      name: "@serialport/parser-delimiter",
    });
    writePackage(join(root, "node_modules", "plain"), { name: "plain" });
    expect(findNativeNestedSiblings(root)).toEqual([]);
  });
});

describe("packed tarball install layout (#103)", () => {
  it(
    "installs like OpenClaw with the runtime npm (shrinkwrap honoured) without nested siblings",
    () => {
      const installRoot = packAndUnpack("meshcore-pack-");
      expect(existsSync(join(installRoot, "npm-shrinkwrap.json"))).toBe(true);
      execFileSync(NPM, OPENCLAW_INSTALL_ARGS, { cwd: installRoot, env: childEnv(), stdio: "pipe" });
      expectSafeLayout(installRoot);
    },
    300_000,
  );

  // npm 12 no longer reads npm-shrinkwrap.json, so on hosts with npm 12 only
  // the package.json override keeps the layout safe. The openclaw
  // devDependency brings npm 12 along; use it when it is there.
  const npm12Cli = join(REPO_ROOT, "node_modules", "npm", "bin", "npm-cli.js");
  const npm12Version = readPackageJson(join(REPO_ROOT, "node_modules", "npm")) as { version?: string } | undefined;
  it.runIf(existsSync(npm12Cli) && (npm12Version?.version ?? "").startsWith("12."))(
    "installs without nested siblings when npm 12 ignores the shrinkwrap",
    () => {
      const installRoot = packAndUnpack("meshcore-pack12-");
      execFileSync(process.execPath, [npm12Cli, ...OPENCLAW_INSTALL_ARGS], {
        cwd: installRoot,
        env: childEnv(),
        stdio: "pipe",
      });
      expectSafeLayout(installRoot);
    },
    300_000,
  );
});
