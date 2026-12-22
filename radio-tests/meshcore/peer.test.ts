import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { PeerAirtimeGuard } from "../core/airtime-guard.js";
import { SafetyStop, sleep } from "../core/util.js";
import { MeshcorePeer } from "./peer.js";

const GW = Buffer.from("ab".repeat(32), "hex");
const ME = Buffer.from("cd".repeat(32), "hex");

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
}

/** A tiny fake MeshCore companion (TCP framing "<" in, ">" out) that answers like a node. */
function fakeCompanion(opts: { gatewayPath: number }) {
  const received: Array<{ attempt: number; ts: number; prefix: string; text: string }> = [];
  const queue: Buffer[] = [];
  let sock: Socket | undefined;
  const send = (payload: Buffer): void => {
    const h = Buffer.alloc(3);
    h[0] = 0x3e;
    h.writeUInt16LE(payload.length, 1);
    sock?.write(Buffer.concat([h, payload]));
  };
  const server: Server = createServer((s) => {
    sock = s;
    let buf = Buffer.alloc(0);
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 3 && buf[0] === 0x3c) {
        const len = buf.readUInt16LE(1);
        if (buf.length < 3 + len) break;
        const f = buf.subarray(3, 3 + len);
        buf = buf.subarray(3 + len);
        const cmd = f[0];
        if (cmd === 22) {
          send(Buffer.concat([Buffer.from([13, 3]), Buffer.alloc(6), Buffer.from("08 Dec 2026\0"), Buffer.from("Heltec V4")]));
        } else if (cmd === 1) {
          send(Buffer.concat([Buffer.from([5, 1, 22, 22]), ME, u32(0), u32(0), Buffer.alloc(3), Buffer.from([0]), u32(869618), u32(62500), Buffer.from([8, 8]), Buffer.from("test-peer")]));
        } else if (cmd === 4) {
          send(Buffer.concat([Buffer.from([2]), u32(1)]));
          const name = Buffer.alloc(32);
          name.write("gw");
          send(Buffer.concat([Buffer.from([3]), GW, Buffer.from([1, 0, opts.gatewayPath & 0xff]), Buffer.alloc(64), name, u32(0), u32(0), u32(0), u32(0)]));
          send(Buffer.concat([Buffer.from([4]), u32(0)]));
        } else if (cmd === 2) {
          const attempt = f[2]!;
          const ts = f.readUInt32LE(3);
          const prefix = f.subarray(7, 13).toString("hex");
          const text = f.subarray(13).toString("utf8");
          received.push({ attempt, ts, prefix, text });
          send(Buffer.concat([Buffer.from([6, opts.gatewayPath < 0 ? 1 : 0]), u32(0x1234), u32(5000)]));
          // The "gateway" answers shortly after, like a radio reply arriving.
          setTimeout(() => {
            queue.push(Buffer.concat([Buffer.from([7]), GW.subarray(0, 6), Buffer.from([255, 0]), u32(ts + 5), Buffer.from(`echo ${text.slice(0, 20)}`)]));
            send(Buffer.from([0x83]));
          }, 50);
        } else if (cmd === 10) {
          const next = queue.shift();
          send(next ?? Buffer.from([10]));
        }
      }
    });
  });
  return { server, received };
}

let server: Server | undefined;
afterEach(() => server?.close());

async function start(gatewayPath: number) {
  const fake = fakeCompanion({ gatewayPath });
  server = fake.server;
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  const guard = new PeerAirtimeGuard({ perRunMs: 60_000, perHourMs: 120_000 });
  const peer = new MeshcorePeer({ transport: "tcp", host: "127.0.0.1", port }, guard, 1, () => undefined);
  return { fake, peer, guard };
}

describe("MeshcorePeer against a fake companion", () => {
  it("handshakes, reads self info and the gateway contact, sends with explicit timestamp and attempt, and drains replies", async () => {
    const { fake, peer, guard } = await start(0);
    await peer.connect(5_000);
    expect(peer.publicKeyHex).toBe(ME.toString("hex"));
    expect(peer.freqMhz).toBeCloseTo(869.618, 3);
    expect(peer.radio.bandwidthHz).toBe(62500);
    await peer.refreshGatewayContact(GW.toString("hex"));
    expect(peer.gatewayContact).toEqual({ outPathLen: 0, advName: "gw" });
    peer.allowedDestination = GW.toString("hex");
    const r = await peer.sendDm(GW.toString("hex"), "RT ABC: hi", { senderTimestamp: 1_765_000_000, attempt: 1, what: "t" });
    expect(r).toEqual({ senderTimestamp: 1_765_000_000, flood: false });
    expect(fake.received).toEqual([{ attempt: 1, ts: 1_765_000_000, prefix: GW.subarray(0, 6).toString("hex"), text: "RT ABC: hi" }]);
    expect(guard.usedThisRunMs).toBeGreaterThan(0);
    for (let i = 0; i < 40 && peer.textsFrom(GW.toString("hex"), 0).length === 0; i++) await sleep(50);
    const got = peer.textsFrom(GW.toString("hex"), 0);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ text: "echo RT ABC: hi", senderTimestamp: 1_765_000_005, pathLen: 255 });
    await peer.disconnect();
  });

  it("refuses any destination but the gateway, and stops after the flood allowance", async () => {
    const { peer } = await start(-1);
    await peer.connect(5_000);
    await peer.refreshGatewayContact(GW.toString("hex"));
    peer.allowedDestination = GW.toString("hex");
    await expect(peer.sendDm("ef".repeat(32), "x", { what: "wrong" })).rejects.toThrow(SafetyStop);
    const first = await peer.sendDm(GW.toString("hex"), "first", { what: "flood 1" });
    expect(first.flood).toBe(true);
    await expect(peer.sendDm(GW.toString("hex"), "second", { what: "flood 2" })).rejects.toThrow(/flood allowance/);
    await peer.disconnect();
  });
});
