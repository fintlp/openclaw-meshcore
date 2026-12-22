/**
 * Opt-in (--with cli): outbound checks through the normal OpenClaw CLI,
 * `openclaw message send`, the same command an operator would type. It goes
 * through the running gateway like any other send, is charged to the plugin's
 * own send limits and airtime budget, and changes no config. No shell is
 * involved: arguments are passed as an array.
 */
import { execFile } from "node:child_process";
import { delimiter } from "node:path";

export type CliResult = { code: number | null; stdout: string; stderr: string };

/**
 * The environment for calls to `openclaw`. npx and npm run put the clone's
 * node_modules/.bin first in PATH, and the clone has its own OpenClaw to build
 * against. That version can be older than the gateway: it may fail to log in,
 * or open its own connection to the node and push the gateway off it.
 */
export function installedCliEnv(): NodeJS.ProcessEnv {
  const path = (process.env.PATH ?? "").split(delimiter).filter((dir) => !/[\\/]node_modules[\\/]\.bin[\\/]?$/.test(dir));
  return { ...process.env, PATH: path.join(delimiter) };
}

export function openclawMessageSend(params: {
  bin: string;
  channel: string;
  account?: string;
  target: string;
  message: string;
  timeoutMs?: number;
}): Promise<CliResult> {
  const args = ["message", "send", "--channel", params.channel, "--target", params.target, "--message", params.message];
  if (params.account && params.account !== "default") args.push("--account", params.account);
  return new Promise((resolve) => {
    execFile(params.bin, args, { timeout: params.timeoutMs ?? 90_000, maxBuffer: 1024 * 1024, env: installedCliEnv() }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : null) : 0;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") + (err && code === null ? `\n${err.message}` : "") });
    });
  });
}
