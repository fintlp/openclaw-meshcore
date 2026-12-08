import { resolveMeshcoreAccount } from "./accounts.js";
import {
  connectMeshcoreDevice,
  disconnectMeshcoreDevice,
  getMeshcoreDevice,
  type MeshcoreDeviceHandle,
} from "./device-client.js";
import { describeMeshcoreListenedChannels } from "./channel-class.js";
import { bytesToHex } from "./protocol.js";
import { formatMeshcoreEndpoint } from "./transport.js";
import type { CoreConfig, MeshcoreProbe } from "./types.js";

function formatError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return typeof err === "string" ? err : JSON.stringify(err);
}

function describeSelfInfo(handle: MeshcoreDeviceHandle): MeshcoreProbe["selfInfo"] {
  const pubkey = handle.selfInfo?.publicKey;
  if (!pubkey) {
    return undefined;
  }
  return {
    nodeId: `!${bytesToHex(pubkey)}`,
    longName: handle.selfInfo?.name ?? "",
    firmwareVersion: handle.deviceInfo?.firmware_build_date ?? "",
    hardwareModel: handle.deviceInfo?.manufacturerModel ?? "",
    batteryMv: handle.batteryMv,
  };
}

export async function probeMeshcore(
  cfg: CoreConfig,
  opts?: { accountId?: string; timeoutMs?: number },
): Promise<MeshcoreProbe> {
  const account = resolveMeshcoreAccount({ cfg, accountId: opts?.accountId });
  const base: MeshcoreProbe = {
    ok: false,
    transport: "tcp",
    host: account.host,
    port: account.port,
  };

  if (!account.configured) {
    return {
      ...base,
      error: "missing host",
    };
  }

  // The node serves one companion client at a time and the running channel
  // holds that slot. connectMeshcoreDevice() replaces the handle registered
  // for this account, so dialing here while the channel owns a handle would
  // close the live connection and kick the channel off the node (each
  // `openclaw channels status --probe` then forced a channel restart). When a
  // handle exists in this process, report from it and never dial.
  const live = getMeshcoreDevice(account.accountId);
  if (live) {
    if (!live.connected) {
      return {
        ...base,
        error: "channel is connecting; probe skipped so it does not take the node's only companion slot",
      };
    }
    return {
      ...base,
      ok: true,
      selfInfo: describeSelfInfo(live),
      ...describeMeshcoreListenedChannels({ cfg, account, labels: live.channels }),
    };
  }

  const started = Date.now();
  const timeoutMs = opts?.timeoutMs ?? 8_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const handle = await connectMeshcoreDevice({
      accountId: account.accountId,
      host: account.host,
      port: account.port,
      connectTimeoutMs: timeoutMs,
      handshakeTimeoutMs: timeoutMs,
    });

    const elapsed = Date.now() - started;
    const selfInfo = describeSelfInfo(handle);
    const channelView = describeMeshcoreListenedChannels({ cfg, account, labels: handle.channels });

    await disconnectMeshcoreDevice(account.accountId);

    return {
      ...base,
      ok: true,
      latencyMs: elapsed,
      selfInfo,
      ...channelView,
    };
  } catch (err) {
    return {
      ...base,
      error: formatError(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function describeMeshcoreProbeTarget(account: { host: string; port: number }): string {
  return formatMeshcoreEndpoint(account);
}
