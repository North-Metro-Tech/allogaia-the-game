import type { KeyObject } from 'node:crypto';
import { z } from 'zod';
import { HELIOS_DAYS_PER_YEAR, TIMES_OF_DAY, WEATHER } from '../content/calendar';
import { MaterialId, MAX_EXITS, NodeId, RecipeId } from '../content/world';
import { RISK } from '../mission/route/events';
import { HazardClaim } from '../protocol/agentTools';
import { canonical } from '../protocol/canonical';
import { Ids } from '../protocol/ids';
import { Hex64, PublicKey, publicKeyOf, sha256, Signature, signText, verifyText } from './keys';

/**
 * Intel packet v0 (NOR-502, ADR-CG-016 R1): the atomic unit of the intel
 * economy. One typed claim, signed by its author, citing the oracle's
 * attestation of the run it came from. Data, never prose: the one free-text
 * field, `colour`, is capped and goes only to the quarantined reader.
 *
 * Wire format: the packet's canonical JSON (RFC 8785 for this data) in UTF-8,
 * at most MAX_PACKET_BYTES. A packet has exactly one valid byte string, so
 * reformatting, reordering or duplicating keys is a drop, not a new packet.
 * `readPacket` is the only way in: anything that fails is dropped and logged,
 * with no best-effort parsing. The schema checks shape and signature only;
 * whether the claim is true is the market's call (seasonal spec §7).
 */

export const PACKET_FORMAT = 'allogaia.intel-packet/0' as const;
export const INTEL_TYPES = ['location', 'event', 'hazard', 'price', 'warning'] as const;
export type IntelType = (typeof INTEL_TYPES)[number];
/** Every schema-valid packet fits (tested). Anything longer is dropped before it is decoded. */
export const MAX_PACKET_BYTES = 4096;
/** In UTF-16 code units. */
export const COLOUR_MAX = 280;

const where = { node_id: NodeId, time_of_day: z.enum(TIMES_OF_DAY), weather: z.enum(WEATHER) };
const Exit = z.strictObject({ to: NodeId, travel_min: z.int().min(0).max(24 * 60) });

/**
 * One typed body per intel type, each pinned to the authored world so a claim
 * can be checked against what the oracle told the run. PROVISIONAL until the
 * NOR-544 taxonomy study; a change here is a new packet format version.
 */
export const Bodies = {
  /** A node and every way out of it, as `look` showed them: sorted by destination, no repeats. */
  location: z
    .strictObject({ node_id: NodeId, exits: z.array(Exit).min(1).max(MAX_EXITS) })
    .refine((b) => b.exits.every((e, i) => e.to !== b.node_id && (i === 0 || b.exits[i - 1]!.to < e.to)), {
      message: 'exits must be sorted by destination, without repeats or the node itself',
    }),
  /** The weather on a Helios day of the season. Solar storms are planet-wide. */
  event: z.strictObject({ helios_day: z.int().min(0).max(HELIOS_DAYS_PER_YEAR - 1), weather: z.enum(WEATHER) }),
  /** A hazard at a node under given conditions: the claim `draft_intel_listing` takes. */
  hazard: z.strictObject({ ...where, claim: HazardClaim }),
  /** What an item fetches, in credits. The MVP has no market, so nothing attests a price yet. */
  price: z.strictObject({ item_id: z.union([MaterialId, RecipeId]), credits: z.int().min(0).max(1_000_000) }),
  /** The risk band for arriving at a node under given conditions, as `look` rated it. */
  warning: z.strictObject({ ...where, risk: z.enum(RISK) }),
} as const;

const typed = <T extends IntelType>(t: T) => ({ intel_type: z.literal(t), body: Bodies[t] });

/** A typed claim: what a packet carries, and what an attestation lists. */
export const Fact = z.discriminatedUnion('intel_type', [
  z.strictObject(typed('location')),
  z.strictObject(typed('event')),
  z.strictObject(typed('hazard')),
  z.strictObject(typed('price')),
  z.strictObject(typed('warning')),
]);

/**
 * The only free text in a packet: optional, one line, capped. No control or
 * format characters (bidi overrides, zero-width), line separators or lone
 * surrogates. Untrusted player text: it reaches an agent only through the
 * quarantined reader (NOR-505), never a planner.
 */
export const Colour = z.string().min(1).max(COLOUR_MAX).regex(/^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+$/u);

const envelope = {
  format: z.literal(PACKET_FORMAT),
  season_id: Ids.season,
  /** The author's Ed25519 public key. The attestation names the same key. */
  author_key: PublicKey,
  /** `attestationRef` of the oracle's attestation for the run this came from. */
  attestation_ref: Hex64,
  /** When the author signed it (epoch ms). */
  issued_at: z.int().min(0),
  colour: Colour.optional(),
};
const unsigned = <T extends IntelType>(t: T) => z.strictObject({ ...envelope, ...typed(t) });
const signed = <T extends IntelType>(t: T) => z.strictObject({ ...envelope, ...typed(t), sig: Signature });

export const UnsignedPacket = z.discriminatedUnion('intel_type', [unsigned('location'), unsigned('event'), unsigned('hazard'), unsigned('price'), unsigned('warning')]);
/** `sig`: Ed25519 by `author_key` over the canonical JSON of every other field. */
export const Packet = z.discriminatedUnion('intel_type', [signed('location'), signed('event'), signed('hazard'), signed('price'), signed('warning')]);

export type FactT = z.infer<typeof Fact>;
export type PacketT = z.infer<typeof Packet>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** What an author writes; the format and their key are filled in when signing. */
export type PacketContent = DistributiveOmit<z.input<typeof UnsignedPacket>, 'format' | 'author_key'>;

export function signPacket(content: PacketContent, privateKey: KeyObject): PacketT {
  const body = UnsignedPacket.parse({ ...content, format: PACKET_FORMAT, author_key: publicKeyOf(privateKey) });
  return Packet.parse({ ...body, sig: signText(canonical(body), privateKey) });
}

/** The packet's one valid byte string, as UTF-8 text. */
export function encodePacket(p: PacketT): string {
  return canonical(p);
}

/**
 * Content address over everything but the signature, so no other spelling of
 * a signature can make the same packet look new. Fits the protocol's packet id.
 */
export function packetId(p: PacketT): string {
  const { sig: _sig, ...body } = p;
  return `pkt_${sha256(canonical(body)).slice(0, 26)}`;
}

export function factOf(p: PacketT): FactT {
  return { intel_type: p.intel_type, body: p.body } as FactT;
}

export const DROP_REASONS = ['oversize', 'not_utf8', 'not_json', 'invalid_schema', 'not_canonical', 'bad_signature'] as const;
export type DropReason = (typeof DROP_REASONS)[number];

/** The drop log keeps why, how big, and a digest to spot repeats: never the bytes, which may carry a payload. */
export interface PacketDrop {
  reason: DropReason;
  bytes: number;
  /** sha256 of the input. Null when it was oversize: that is never read. */
  sha256: string | null;
}

export type ReadResult = { ok: true; packet: PacketT; packet_id: string } | { ok: false; reason: DropReason };

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * The only door for a packet from the wire: size, UTF-8, JSON, schema, the one
 * canonical spelling, then the author's signature. A failure at any step drops
 * the packet and logs it. Never throws on input.
 */
export function readPacket(raw: Uint8Array | string, logDrop: (e: PacketDrop) => void): ReadResult {
  const size = typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : raw.byteLength;
  const drop = (reason: DropReason): ReadResult => {
    logDrop({ reason, bytes: size, sha256: reason === 'oversize' ? null : sha256(raw) });
    return { ok: false, reason };
  };
  if (size > MAX_PACKET_BYTES) return drop('oversize');

  let text: string;
  if (typeof raw === 'string') {
    if (LONE_SURROGATE.test(raw)) return drop('not_utf8');
    text = raw;
  } else {
    try {
      text = utf8.decode(raw);
    } catch {
      return drop('not_utf8');
    }
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return drop('not_json');
  }
  const parsed = Packet.safeParse(json);
  if (!parsed.success) return drop('invalid_schema');
  const packet = parsed.data;
  // Also what rejects duplicate keys: JSON.parse keeps the last, and the canonical form has one.
  if (encodePacket(packet) !== text) return drop('not_canonical');
  const { sig, ...body } = packet;
  if (!verifyText(canonical(body), packet.author_key, sig)) return drop('bad_signature');
  return { ok: true, packet, packet_id: packetId(packet) };
}
