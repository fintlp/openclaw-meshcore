/**
 * The MeshCore test peer: one of the operator's own companion nodes, never the
 * gateway's (a MeshCore node serves one companion client at a time, so a
 * second client on the gateway's node would push the gateway off). It uses
 * the same @liamcottle/meshcore.js the plugin uses, over TCP 5000 (WiFi
 * companion firmware) or USB serial (USB companion firmware), and only sends
 * DMs to the gateway's public key.
 */
import { Constants, TCPConnection } from "@liamcottle/meshcore.js";
import type { LoraRadio } from "../../src/airtime-budget.js";
import { MESHCORE_FALLBACK_RADIO, meshcorePacketMs, meshcoreRadioFromSelfInfo } from "../../src/lora-radio.js";
import type { PeerAirtimeGuard } from "../core/airtime-guard.js";
import { SafetyStop, sleep } from "../core/util.js";

export type PeerConfig = { transport: "tcp" | "serial"; host?: string; port: number; serialPath?: string };

/** The connection surface the harness uses (TCPConnection and NodeJSSerialConnection share it). */
type Conn = {
  connect(): Promise<void>;
  close(): void | Promise<void>;
  on(event: string | number, l: (...a: any[]) => void): unknown;
  off(event: string | number, l: (...a: any[]) => void): unknown;
  once(event: string | number, l: (...a: any[]) => void): unknown;
  getSelfInfo(timeoutMillis?: number | null): Promise<Record<string, unknown>>;
  getContacts(): Promise<Array<Record<string, unknown>>>;
  getWaitingMessages(): Promise<Array<Record<string, unknown>> | null>;
  sendCommandSendTxtMsg(txtType: number, attempt: number, senderTimestamp: number, pubKeyPrefix: Uint8Array, text: string): Promise<void>;
};

export type HeardMessage = { fromPrefix: string; at: number; text: string; senderTimestamp: number; pathLen: number; txtType: number };

export const TXT_PLAIN = 0;
const RESP_SENT = 6;
const RESP_ERR = 1;
const PUSH_MSG_WAITING = 0x83;

export function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

export class MeshcorePeer {
  conn?: Conn;
  selfInfo?: Record<string, unknown>;
  publicKeyHex?: string;
  name?: string;
  gatewayContact?: { outPathLen: number; advName: string };
  readonly heard: HeardMessage[] = [];
  floodSends = 0;
  /** The only key this peer may send to (the gateway radio). Set by the runner. */
  allowedDestination?: string;
  private draining = false;
  private poller?: ReturnType<typeof setInterval>;

  constructor(
    private readonly cfg: PeerConfig,
    private readonly guard: PeerAirtimeGuard,
    private readonly maxFloodSends: number,
    private readonly log: (line: string) => void,
  ) {}

  get radio(): LoraRadio {
    return meshcoreRadioFromSelfInfo(this.selfInfo as never) ?? MESHCORE_FALLBACK_RADIO;
  }

  /** Radio frequency in MHz, whatever unit the firmware reports. */
  get freqMhz(): number | undefined {
    const f = Number(this.selfInfo?.radioFreq ?? 0);
    if (!f) return undefined;
    return f > 1e8 ? f / 1e6 : f > 1e5 ? f / 1e3 : f;
  }

  async connect(timeoutMs = 30_000): Promise<void> {
    let conn: Conn;
    if (this.cfg.transport === "tcp") {
      conn = new TCPConnection(this.cfg.host!, this.cfg.port) as unknown as Conn;
    } else {
      const mod = (await import("@liamcottle/meshcore.js")) as unknown as { NodeJSSerialConnection: new (path: string) => Conn };
      conn = new mod.NodeJSSerialConnection(this.cfg.serialPath!);
    }
    this.conn = conn;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("peer did not answer the companion handshake")), timeoutMs);
      conn.once("connected", () => {
        clearTimeout(timer);
        resolve();
      });
      conn.once("error", (e: Error) => {
        clearTimeout(timer);
        reject(e);
      });
      conn.once("disconnected", () => {
        clearTimeout(timer);
        reject(new Error("peer closed the companion connection (refused, or another client holds it)"));
      });
      void conn.connect();
    });
    this.selfInfo = await conn.getSelfInfo(10_000);
    this.publicKeyHex = hex(this.selfInfo.publicKey as Uint8Array);
    this.name = String(this.selfInfo.name ?? "");
    conn.on(PUSH_MSG_WAITING, () => void this.drain());
    // Draining is a local companion request, no radio traffic.
    this.poller = setInterval(() => void this.drain(), 3_000);
    this.poller.unref?.();
  }

  async refreshGatewayContact(gatewayKeyHex: string): Promise<void> {
    const contacts = await this.conn!.getContacts();
    const c = contacts.find((x) => hex(x.publicKey as Uint8Array) === gatewayKeyHex);
    this.gatewayContact = c ? { outPathLen: Number(c.outPathLen), advName: String(c.advName ?? "") } : undefined;
  }

  private async drain(): Promise<void> {
    if (this.draining || !this.conn) return;
    this.draining = true;
    try {
      const msgs = (await this.conn.getWaitingMessages()) ?? [];
      for (const m of msgs) {
        const cm = (m as { contactMessage?: Record<string, unknown> }).contactMessage;
        if (!cm) continue;
        this.heard.push({
          fromPrefix: hex(cm.pubKeyPrefix as Uint8Array),
          at: Date.now(),
          text: String(cm.text ?? ""),
          senderTimestamp: Number(cm.senderTimestamp ?? 0),
          pathLen: Number(cm.pathLen ?? 0),
          txtType: Number(cm.txtType ?? 0),
        });
      }
    } catch {
      // A failed sync is retried by the poller.
    } finally {
      this.draining = false;
    }
  }

  textsFrom(keyHex: string, since: number): HeardMessage[] {
    const prefix = keyHex.slice(0, 12);
    return this.heard.filter((h) => h.fromPrefix === prefix && h.at >= since);
  }

  airtimeMs(textBytes: number): number {
    return meshcorePacketMs(textBytes, this.radio);
  }

  /**
   * Send a plain DM with an explicit sender timestamp and attempt number.
   * Same timestamp and text = the same message for the plugin's dedupe; a
   * different attempt byte changes the radio packet, so the gateway radio's
   * own seen-table does not hide it.
   */
  async sendDm(toKeyHex: string, text: string, opts: { senderTimestamp?: number; attempt?: number; what: string }): Promise<{ senderTimestamp: number; flood: boolean }> {
    if (!this.conn) throw new Error("peer not connected");
    if (this.allowedDestination === undefined || toKeyHex !== this.allowedDestination) {
      throw new SafetyStop("refusing to send: the peer only sends DMs to the gateway radio");
    }
    const flood = !this.gatewayContact || this.gatewayContact.outPathLen < 0;
    if (flood && this.floodSends >= this.maxFloodSends) {
      throw new SafetyStop(`no direct path to the gateway and the flood allowance (${this.maxFloodSends}) is used up`);
    }
    const textBytes = Buffer.byteLength(text, "utf8");
    this.guard.charge(this.airtimeMs(textBytes), opts.what);
    const senderTimestamp = opts.senderTimestamp ?? Math.floor(Date.now() / 1000);
    const conn = this.conn;
    const sent = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => done(new Error("no Sent response from the peer radio")), 10_000);
      const onSent = (r: Record<string, unknown>): void => done(undefined, r);
      const onErr = (): void => done(new Error("peer radio refused the DM (Err)"));
      function done(err?: Error, r?: Record<string, unknown>): void {
        clearTimeout(timer);
        conn.off(RESP_SENT, onSent);
        conn.off(RESP_ERR, onErr);
        if (err) reject(err);
        else resolve(r!);
      }
      conn.once(RESP_SENT, onSent);
      conn.once(RESP_ERR, onErr);
      conn
        .sendCommandSendTxtMsg(TXT_PLAIN, opts.attempt ?? 0, senderTimestamp, Uint8Array.from(Buffer.from(toKeyHex, "hex")), text)
        .catch((e: Error) => done(e));
    });
    const wentFlood = Number(sent.result) === 1;
    if (wentFlood) this.floodSends += 1;
    this.log(`peer TX ${opts.what}: ts ${senderTimestamp} attempt ${opts.attempt ?? 0}, ${textBytes} B, ${wentFlood ? "FLOOD" : "direct"}, ~${(this.airtimeMs(textBytes) / 1000).toFixed(2)} s on air`);
    return { senderTimestamp, flood: wentFlood };
  }

  async disconnect(): Promise<void> {
    if (this.poller) clearInterval(this.poller);
    const c = this.conn;
    this.conn = undefined;
    if (!c) return;
    try {
      await Promise.race([Promise.resolve(c.close()), sleep(3_000)]);
    } catch {
      // Already gone.
    }
  }
}

export { Constants };
