import type { LoraRadio } from "./airtime-budget.js";
import { loraTimeOnAirMs } from "./airtime-budget.js";

/**
 * MeshCore radio settings for airtime accounting.
 *
 * The node reports bandwidth (Hz), spreading factor and coding rate
 * (denominator 5..8) in SelfInfo at connect. MeshCore firmware sets the
 * preamble by spreading factor: 32 symbols at SF8 and below, 16 above
 * (RadioLibWrappers preambleLengthForSF). Older firmware used 16 everywhere;
 * the longer value is the conservative one.
 */
export function meshcorePreambleSymbols(spreadingFactor: number): number {
  return spreadingFactor <= 8 ? 32 : 16;
}

/** EU/UK narrow (869.618 MHz, BW 62.5 kHz, SF8, CR 4/8), used until the node reports. */
export const MESHCORE_FALLBACK_RADIO: LoraRadio = {
  bandwidthHz: 62_500,
  spreadingFactor: 8,
  codingRate: 8,
  preambleSymbols: meshcorePreambleSymbols(8),
};

/**
 * Bytes on air around the text of one direct message, conservative: header
 * (1), path length (1), up to 16 path bytes, destination and source hashes
 * (2), MAC (2), and the AES block padding of timestamp (4) + flags (1) + text.
 */
export function meshcoreDmPacketBytes(textBytes: number): number {
  const encrypted = Math.ceil((5 + textBytes) / 16) * 16;
  return Math.min(MESHCORE_MAX_PACKET_BYTES, 1 + 1 + 16 + 2 + 2 + encrypted);
}

/** Firmware maximum LoRa packet (MAX_TRANS_UNIT). */
export const MESHCORE_MAX_PACKET_BYTES = 255;

type SelfInfoRadio = { radioBw?: number; radioSf?: number; radioCr?: number };

/** Radio settings from SelfInfo, or undefined when the node reported none. */
export function meshcoreRadioFromSelfInfo(selfInfo: SelfInfoRadio | undefined): LoraRadio | undefined {
  const bw = Number(selfInfo?.radioBw ?? 0);
  const sf = Number(selfInfo?.radioSf ?? 0);
  const cr = Number(selfInfo?.radioCr ?? 0);
  if (!(bw > 0 && sf > 0 && cr > 0)) {
    return undefined;
  }
  return { bandwidthHz: bw, spreadingFactor: sf, codingRate: cr, preambleSymbols: meshcorePreambleSymbols(sf) };
}

/** Time on air of one DM packet carrying textBytes of text. */
export function meshcorePacketMs(textBytes: number, radio: LoraRadio): number {
  return loraTimeOnAirMs(meshcoreDmPacketBytes(textBytes), radio);
}
