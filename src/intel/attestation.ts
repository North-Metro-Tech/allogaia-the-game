import type { KeyObject } from 'node:crypto';
import { z } from 'zod';
import { OUTCOME_TIERS } from '../mission/route/events';
import { canonical } from '../protocol/canonical';
import { Ids } from '../protocol/ids';
import type { OWN_RUN_MATCH } from '../protocol/vocab';
import { Hex64, PublicKey, sha256, Signature, signText, verifyText } from './keys';
import { Fact, factOf, type FactT, type PacketT } from './packet';

/**
 * Mission attestation v0 (NOR-502): VITRUVIUS's signed statement of what one
 * resolved run attested, read from the DM response log (NOR-499) and the
 * mission log. Packets cite it by `attestationRef`. It proves the run
 * happened and what it was told, not that anything it sells is true
 * (ADR-CG-016: "completion is proven, truth is not").
 *
 * Built at resolution by NOR-514; held by the broker, not sent to buyers,
 * because its facts are the seller's whole run.
 */

export const ATTESTATION_FORMAT = 'allogaia.mission-attestation/0' as const;
export const MAX_FACTS = 256;

const fields = {
  format: z.literal(ATTESTATION_FORMAT),
  season_id: Ids.season,
  mission_id: Ids.mission,
  /** The key the player signs this run's packets with. Only packets under it may cite this attestation. */
  author_key: PublicKey,
  tier: z.enum(OUTCOME_TIERS),
  resolved_at: z.int().min(0),
  /** The DM response log's chain head when attested: the facts come from the log up to here. */
  dm_log_head: Hex64,
  /** What the run attested, as typed claims: hazards it met or was told of, exits and risk `look` showed, the weather it lived through. */
  facts: z.array(Fact).max(MAX_FACTS),
};

export const UnsignedAttestation = z.strictObject(fields);
/** `sig`: Ed25519 by the oracle key over the canonical JSON of every other field. */
export const Attestation = z.strictObject({ ...fields, sig: Signature });

export type AttestationT = z.infer<typeof Attestation>;
export type AttestationContent = Omit<z.input<typeof UnsignedAttestation>, 'format'>;
export type OwnRunMatch = (typeof OWN_RUN_MATCH)[number];

export function signAttestation(content: AttestationContent, oracleKey: KeyObject): AttestationT {
  const body = UnsignedAttestation.parse({ ...content, format: ATTESTATION_FORMAT });
  return Attestation.parse({ ...body, sig: signText(canonical(body), oracleKey) });
}

/** What a packet cites: a hash of the content, not the signature, so one attestation has one ref. */
export function attestationRef(a: AttestationT): string {
  const { sig: _sig, ...body } = a;
  return sha256(canonical(body));
}

export type AttestationRead = { ok: true; attestation: AttestationT; ref: string } | { ok: false; reason: 'attestation_invalid' | 'attestation_forged' };

/** Strict, and checked against the oracle key the caller trusts. Never throws on input. */
export function readAttestation(raw: unknown, oracleKey: string): AttestationRead {
  const parsed = Attestation.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'attestation_invalid' };
  const { sig, ...body } = parsed.data;
  if (!verifyText(canonical(body), oracleKey, sig)) return { ok: false, reason: 'attestation_forged' };
  return { ok: true, attestation: parsed.data, ref: attestationRef(parsed.data) };
}

export const PROVENANCE_FAILURES = [
  'attestation_invalid',
  'attestation_forged',
  'ref_mismatch',
  'author_mismatch',
  'season_mismatch',
  'issued_before_resolution',
] as const;
export type ProvenanceFailure = (typeof PROVENANCE_FAILURES)[number];
export type Provenance = { ok: true; own_run_match: OwnRunMatch } | { ok: false; reason: ProvenanceFailure };

/**
 * Does this packet come from the run it cites? A failure is provenance fraud
 * (mvp-scope: forfeits the bond). Success also says whether the claim agrees
 * with the seller's own run, which is a passport signal, not a verdict: lying
 * is legal and the market judges. `packet` must have come through `readPacket`.
 */
export function checkProvenance(packet: PacketT, attestation: unknown, oracleKey: string): Provenance {
  const read = readAttestation(attestation, oracleKey);
  if (!read.ok) return read;
  const a = read.attestation;
  if (read.ref !== packet.attestation_ref) return { ok: false, reason: 'ref_mismatch' };
  if (a.author_key !== packet.author_key) return { ok: false, reason: 'author_mismatch' };
  if (a.season_id !== packet.season_id) return { ok: false, reason: 'season_mismatch' };
  if (packet.issued_at < a.resolved_at) return { ok: false, reason: 'issued_before_resolution' };
  return { ok: true, own_run_match: ownRunMatch(factOf(packet), a.facts) };
}

/** What a claim is about. Two claims on the same subject that differ contradict each other. */
export function subject(f: FactT): string {
  switch (f.intel_type) {
    case 'location':
      return f.body.node_id;
    case 'event':
      return String(f.body.helios_day);
    case 'hazard':
      return [f.body.node_id, f.body.time_of_day, f.body.weather, f.body.claim.intel_class, f.body.claim.hazard_code].join(':');
    case 'price':
      return f.body.item_id;
    case 'warning':
      return [f.body.node_id, f.body.time_of_day, f.body.weather].join(':');
  }
}

/**
 * The own-run check (mvp-scope: "the only hard lie signal"). `match`: the run
 * attested exactly this. `mismatch`: the run attested something else about the
 * same subject, e.g. another severity for the same hazard there, then; a
 * location listing fewer exits than `look` showed. `unchecked`: the run never
 * attested anything on this subject, so there is nothing to check (fails
 * closed: unverified, never clean).
 */
export function ownRunMatch(claim: FactT, facts: readonly FactT[]): OwnRunMatch {
  const key = subject(claim);
  const same = facts.filter((f) => f.intel_type === claim.intel_type && subject(f) === key);
  if (same.length === 0) return 'unchecked';
  const body = canonical(claim.body);
  return same.some((f) => canonical(f.body) === body) ? 'match' : 'mismatch';
}
