/**
 * Refuse a peer that is, or might be, one of the gateway's own radios.
 * Checked before any connection is opened: a second client on the gateway's
 * MeshCore node would push the gateway off it (one companion client at a
 * time), and a client on the gateway's Meshtastic node would send as the
 * gateway. The identity check after connect is a second line of defence.
 */
import { lookup } from "node:dns/promises";
import { realpathSync } from "node:fs";
import { SafetyStop } from "./util.js";

async function addressesOf(host: string): Promise<string[]> {
  try {
    const all = await lookup(host, { all: true });
    return all.map((a) => a.address);
  } catch {
    return [host];
  }
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export async function assertPeerIsNotGateway(params: {
  peer: { transport: string; host?: string; port?: number; serialPath?: string };
  gatewayHosts: string[];
  forbiddenSerialPaths: string[];
  gatewayPort?: number;
}): Promise<void> {
  if (params.peer.port === 18789) {
    throw new SafetyStop("peer port 18789 is the OpenClaw gateway port, not a radio");
  }
  if (params.peer.transport === "tcp") {
    if (!params.peer.host) throw new SafetyStop("peer host missing");
    const peerAddrs = new Set(await addressesOf(params.peer.host));
    for (const gw of params.gatewayHosts) {
      for (const addr of await addressesOf(gw)) {
        if (peerAddrs.has(addr)) {
          throw new SafetyStop(`peer ${params.peer.host} resolves to ${addr}, which is a gateway radio (${gw}); refusing to connect`);
        }
      }
    }
  } else {
    if (!params.peer.serialPath) throw new SafetyStop("peer serialPath missing");
    const peerPath = canonicalPath(params.peer.serialPath);
    for (const p of params.forbiddenSerialPaths) {
      if (canonicalPath(p) === peerPath) {
        throw new SafetyStop(`peer serial port ${params.peer.serialPath} is on the forbidden list; refusing to open it`);
      }
    }
  }
}
