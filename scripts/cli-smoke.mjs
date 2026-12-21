#!/usr/bin/env node
// CLI smoke test: load the built plugin through the real OpenClaw command line,
// the way `openclaw message send` does, in a throwaway state directory.
//
// The unit tests import the plugin's modules, and the gateway loads the plugin
// in full mode. The CLI loads it in discovery mode, where the host skips
// registerFull, so a plugin can work in the gateway and still fail in the CLI.
//
// Two checks:
// 1. `message send --dry-run` loads the plugin and routes the send through the
//    gateway.
// 2. A real `message send` with no gateway running fails and never opens a
//    connection to the node. A node serves one client, so a connection from the
//    CLI would cut off a running gateway.
//
// Nothing leaves this machine. Run `npm run build` first.
// Usage: node scripts/cli-smoke.mjs

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TARGETS = { meshtastic: "!0a0b0c0d", meshcore: `!${"ab".repeat(32)}` };
const CLI_TIMEOUT_MS = 90_000;

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const channel = JSON.parse(readFileSync(join(root, "openclaw.plugin.json"), "utf8")).id;
const cli = join(root, "node_modules", "openclaw", "openclaw.mjs");
const hostVersion = JSON.parse(
  readFileSync(join(root, "node_modules", "openclaw", "package.json"), "utf8"),
).version;

if (!existsSync(join(root, "dist", "index.js"))) {
  console.error("cli-smoke: dist/index.js is missing, run npm run build first.");
  process.exit(1);
}

/** Listen on a free local port and count the connections. */
async function listen() {
  const seen = { connections: 0 };
  const server = createServer((socket) => {
    seen.connections += 1;
    socket.on("error", () => {});
    socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { seen, server, port: server.address().port };
}

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env, cwd: env.HOME });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), CLI_TIMEOUT_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

const failures = [];
function check(ok, text, output) {
  console.log(`${ok ? "ok  " : "FAIL"} ${text}`);
  if (!ok) {
    failures.push(text);
    console.log(output.trim().split("\n").slice(-15).join("\n"));
  }
}

const home = mkdtempSync(join(tmpdir(), "cli-smoke-"));
const node = await listen();
// A port that was free a moment ago: no gateway answers there.
const unused = await listen();
await new Promise((resolve) => unused.server.close(resolve));

try {
  const stateDir = join(home, "state");
  mkdirSync(stateDir);
  writeFileSync(
    join(stateDir, "openclaw.json"),
    JSON.stringify({
      gateway: { mode: "local", port: unused.port, auth: { mode: "token", token: "cli-smoke" } },
      plugins: { load: { paths: [root] }, entries: { [channel]: { enabled: true } } },
      channels: { [channel]: { enabled: true, host: "127.0.0.1", port: node.port } },
    }),
  );
  // No OPENCLAW_* value from the caller may point the CLI at a real gateway.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("OPENCLAW_")),
  );
  Object.assign(env, { HOME: home, OPENCLAW_STATE_DIR: stateDir, NO_COLOR: "1" });

  console.log(`cli-smoke: ${channel} on OpenClaw ${hostVersion}`);
  const send = ["message", "send", "--channel", channel, "--target", TARGETS[channel], "--message", "test"];

  const dry = await runCli([...send, "--dry-run", "--json"], env);
  check(dry.code === 0, "message send --dry-run loads the plugin", dry.output);
  check(/"via":\s*"gateway"/.test(dry.output), "the send is routed through the gateway", dry.output);

  const real = await runCli(send, env);
  check(real.code !== 0, "message send fails while no gateway runs", real.output);
  check(!/plugin load failed|failed during register/.test(real.output), "the plugin loads for a real send", real.output);
  check(node.seen.connections === 0, "the CLI opens no connection to the node", real.output);
  if (process.argv.includes("--verbose")) console.log(dry.output, real.output);
} finally {
  node.server.close();
  rmSync(home, { recursive: true, force: true });
}

process.exit(failures.length ? 1 : 0);
