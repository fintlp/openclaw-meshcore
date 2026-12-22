/**
 * Read-only gateway health probes. Nothing here talks to the gateway's port
 * or changes its state: the process id comes from `launchctl list <label>`
 * (macOS, same user), and trouble lines come from the log tail.
 */
import { execFile } from "node:child_process";

export type GatewayPid = { pid?: number; note: string };

export function parseLaunchctlPid(output: string): number | undefined {
  const m = /"PID"\s*=\s*(\d+)\s*;/.exec(output);
  return m ? Number(m[1]) : undefined;
}

export function readGatewayPid(label: string): Promise<GatewayPid> {
  if (process.platform !== "darwin") {
    return Promise.resolve({ note: "not macOS, gateway process check skipped" });
  }
  return new Promise((resolve) => {
    execFile("launchctl", ["list", label], { timeout: 5_000 }, (err, stdout) => {
      if (err) {
        resolve({ note: `launchctl list ${label} failed: ${err.message.split("\n")[0]}` });
        return;
      }
      const pid = parseLaunchctlPid(String(stdout));
      resolve(pid ? { pid, note: `pid ${pid}` } : { note: `${label} has no PID (not running?)` });
    });
  });
}
