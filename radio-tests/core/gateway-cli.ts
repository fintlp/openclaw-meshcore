/**
 * Opt-in (--with cli): outbound checks through the normal OpenClaw CLI,
 * `openclaw message send`, the same command an operator would type. It goes
 * through the running gateway like any other send, is charged to the plugin's
 * own send limits and airtime budget, and changes no config. No shell is
 * involved: arguments are passed as an array.
 */
import { execFile } from "node:child_process";

export type CliResult = { code: number | null; stdout: string; stderr: string };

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
    execFile(params.bin, args, { timeout: params.timeoutMs ?? 90_000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : null) : 0;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") + (err && code === null ? `\n${err.message}` : "") });
    });
  });
}
