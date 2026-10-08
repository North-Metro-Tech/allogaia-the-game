import type { KeyObject } from 'node:crypto';
import type { z } from 'zod';
import type { DmEntryT } from '../dmlog/dmlog';
import { attestationRef, subject, type AttestationT } from '../intel/attestation';
import { publicKeyOf } from '../intel/keys';
import { Colour, encodePacket, INTEL_TYPES, signPacket, type FactT, type IntelType, type PacketContent } from '../intel/packet';
import { MAX_LISTING_PACKETS } from '../broker/market';
import type { ClaimV1 } from '../protocol/agentTools';
import { canonical } from '../protocol/canonical';
import { INTEL_CLASSES, type IntelClass } from '../protocol/vocab';

/**
 * From a debrief to packets the player can list (NOR-514). Player-side: no
 * oracle key here, and only the player's own key signs (`sealBundle`).
 *
 * Every packet body is a fact the run attested, exactly; so is its envelope
 * (season, attestation ref). The one free-text field, colour, comes only from
 * the player, is checked, sits outside the body, and is handed back separately
 * as `untrusted`. Buyers read it only through the quarantined reader (NOR-505).
 */

type Claim = z.infer<typeof ClaimV1>;

/** An agent's draft claim as a packet body: field for field. */
export function claimFact(c: Claim): FactT {
  return { intel_type: 'hazard', body: { node_id: c.node_id, time_of_day: c.time_of_day, weather: c.weather, claim: c.claim } } as FactT;
}

export interface Draft {
  draft_id: string;
  claims: Claim[];
  ask_price: number;
  bond: number;
}

/** The run's draft, read back from the DM response log: the agent's first accepted `draft_intel_listing` for the mission, by its owner. */
export function draftOf(dm: readonly DmEntryT[], missionId: string, playerRef: string): Draft | null {
  for (const e of dm) {
    if (!e.ok || e.mission_id !== missionId || e.player_ref !== playerRef || e.call.tool !== 'draft_intel_listing') continue;
    const { claims, ask_price, bond } = e.call.args;
    return { draft_id: (e.result as { draft_id: string }).draft_id, claims, ask_price, bond };
  }
  return null;
}

export interface ListingDraft {
  intel_type: IntelType;
  intel_class: IntelClass | null;
  price: number;
  /** Unsigned packets, one broker listing's worth. */
  contents: PacketContent[];
  /** The player's colour, if any: unverified text, never part of what was attested. */
  untrusted: { colour: string } | null;
}

export type ListingDrafts =
  | { ok: true; drafts: ListingDraft[] }
  | { ok: false; reason: 'claim_not_attested' | 'duplicate_claim' | 'issued_before_resolution' | 'invalid_colour' | 'bundle_too_large'; index: number | null };

/**
 * Groups facts into one bundle per type and hazard class (one broker listing each). Each fact must
 * be one the run attested, exactly, and each subject may appear once. Refusals come back as values.
 * `issued_at` is on the game clock.
 */
export function listingDrafts(att: AttestationT, facts: readonly FactT[], opts: { price: number; issued_at: number; untrustedColour?: string }): ListingDrafts {
  if (opts.issued_at < att.resolved_at) return { ok: false, reason: 'issued_before_resolution', index: null };
  if (opts.untrustedColour !== undefined && !Colour.safeParse(opts.untrustedColour).success) return { ok: false, reason: 'invalid_colour', index: null };
  const attested = new Set(att.facts.map((f) => canonical(f)));
  const subjects = new Set<string>();
  const groups = new Map<number, FactT[]>();
  for (const [i, f] of facts.entries()) {
    if (!attested.has(canonical(f))) return { ok: false, reason: 'claim_not_attested', index: i };
    const key = `${f.intel_type}:${subject(f)}`;
    if (subjects.has(key)) return { ok: false, reason: 'duplicate_claim', index: i };
    subjects.add(key);
    const cls = f.intel_type === 'hazard' ? f.body.claim.intel_class : null;
    // Sort key: type, then class, in vocabulary order.
    const group = INTEL_TYPES.indexOf(f.intel_type) * 100 + (cls === null ? 0 : INTEL_CLASSES.indexOf(cls) + 1);
    groups.set(group, [...(groups.get(group) ?? []), f]);
  }
  const envelope = { season_id: att.season_id, attestation_ref: attestationRef(att), issued_at: opts.issued_at, ...(opts.untrustedColour === undefined ? {} : { colour: opts.untrustedColour }) };
  const drafts: ListingDraft[] = [];
  for (const [, group] of [...groups].sort(([a], [b]) => a - b)) {
    if (group.length > MAX_LISTING_PACKETS) return { ok: false, reason: 'bundle_too_large', index: null };
    const head = group[0]!;
    drafts.push({
      intel_type: head.intel_type,
      intel_class: head.intel_type === 'hazard' ? head.body.claim.intel_class : null,
      price: opts.price,
      contents: group.map((f) => ({ ...envelope, ...f }) as PacketContent),
      untrusted: opts.untrustedColour === undefined ? null : { colour: opts.untrustedColour },
    });
  }
  return { ok: true, drafts };
}

/** The player signs a bundle. Refuses any key but the one the run was attested for. Returns wire packets for `broker.list`. */
export function sealBundle(d: ListingDraft, att: AttestationT, privateKey: KeyObject): string[] {
  if (publicKeyOf(privateKey) !== att.author_key) throw new Error('sealBundle: this is not the key the run was attested for');
  return d.contents.map((c) => encodePacket(signPacket(c, privateKey)));
}
