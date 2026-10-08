import { describe, expect, it } from 'vitest';
import { attestationRef, checkProvenance, MAX_FACTS, ownRunMatch, readAttestation, signAttestation } from '../../src/intel/attestation';
import { encodePacket, readPacket, signPacket, type FactT } from '../../src/intel/packet';
import { attestation, author, content, FACTS, oracle, PRICE, RESOLVED_AT, stranger } from './fixtures';

const att = attestation();
const ref = attestationRef(att);
const cite = (fact: FactT, over = {}) => signPacket(content(fact, { attestation_ref: ref, ...over }), author.privateKey);

describe('attestation', () => {
  it('reads back under the oracle key, with a ref that ignores how the signature is spelled', () => {
    expect(readAttestation(att, oracle.publicKey)).toEqual({ ok: true, attestation: att, ref });
    expect(attestationRef({ ...att, sig: 'A'.repeat(86) })).toBe(ref);
    expect(attestationRef(attestation({ tier: 'failure' }))).not.toBe(ref);
  });

  it('is refused off the schema, under another key, or edited after signing', () => {
    expect(readAttestation({ ...att, extra: 1 }, oracle.publicKey)).toEqual({ ok: false, reason: 'attestation_invalid' });
    expect(readAttestation({ ...att, facts: Array(MAX_FACTS + 1).fill(FACTS[1]) }, oracle.publicKey)).toEqual({ ok: false, reason: 'attestation_invalid' });
    expect(readAttestation('not an object', oracle.publicKey)).toEqual({ ok: false, reason: 'attestation_invalid' });
    expect(readAttestation(att, stranger.publicKey)).toEqual({ ok: false, reason: 'attestation_forged' });
    expect(readAttestation({ ...att, facts: [...att.facts, PRICE] }, oracle.publicKey)).toEqual({ ok: false, reason: 'attestation_forged' });
  });
});

describe('provenance', () => {
  it('an honest packet, from the wire, cites its run and matches it', () => {
    for (const fact of FACTS) {
      const read = readPacket(encodePacket(cite(fact)), () => {});
      expect(read.ok).toBe(true);
      if (read.ok) expect(checkProvenance(read.packet, att, oracle.publicKey)).toEqual({ ok: true, own_run_match: 'match' });
    }
  });

  it('refuses a packet that cites another run, another author, another season, or comes before the run ended', () => {
    const hazard = FACTS[2]!;
    expect(checkProvenance(cite(hazard, { attestation_ref: 'b'.repeat(64) }), att, oracle.publicKey)).toEqual({ ok: false, reason: 'ref_mismatch' });
    const theirs = signPacket(content(hazard, { attestation_ref: ref }), stranger.privateKey);
    expect(checkProvenance(theirs, att, oracle.publicKey)).toEqual({ ok: false, reason: 'author_mismatch' });
    expect(checkProvenance(cite(hazard, { season_id: 'ssn_other0001' }), att, oracle.publicKey)).toEqual({ ok: false, reason: 'season_mismatch' });
    expect(checkProvenance(cite(hazard, { issued_at: RESOLVED_AT - 1 }), att, oracle.publicKey)).toEqual({ ok: false, reason: 'issued_before_resolution' });
  });

  it('refuses an attestation the seller signed themselves', () => {
    const { sig: _sig, format: _format, ...body } = att;
    const selfMade = signAttestation(body, author.privateKey);
    expect(attestationRef(selfMade)).toBe(ref); // same content, same ref: the oracle's signature is what counts
    expect(checkProvenance(cite(FACTS[2]!), selfMade, oracle.publicKey)).toEqual({ ok: false, reason: 'attestation_forged' });
  });
});

describe('own-run match', () => {
  const hazard = FACTS[2] as Extract<FactT, { intel_type: 'hazard' }>;
  const with_ = <T extends FactT>(f: T, body: Partial<T['body']>) => ({ ...f, body: { ...f.body, ...body } }) as T;

  it('is a mismatch when the run attested something else about the same subject', () => {
    expect(ownRunMatch(with_(hazard, { claim: { ...hazard.body.claim, severity: 'none' } }), FACTS)).toBe('mismatch');
    const loc = FACTS[0] as Extract<FactT, { intel_type: 'location' }>;
    expect(ownRunMatch(with_(loc, { exits: loc.body.exits.slice(0, 1) }), FACTS)).toBe('mismatch');
    expect(ownRunMatch(with_(FACTS[1] as Extract<FactT, { intel_type: 'event' }>, { weather: 'clear' }), FACTS)).toBe('mismatch');
    expect(ownRunMatch(with_(FACTS[3] as Extract<FactT, { intel_type: 'warning' }>, { risk: 'low' }), FACTS)).toBe('mismatch');
  });

  it('is unchecked when the run attested nothing on the subject', () => {
    expect(ownRunMatch(with_(hazard, { time_of_day: 'day' }), FACTS)).toBe('unchecked');
    expect(ownRunMatch(with_(hazard, { claim: { intel_class: 'fauna_flora', hazard_code: 'spore_mould', severity: 'high' } }), FACTS)).toBe('unchecked');
    expect(ownRunMatch(PRICE, FACTS)).toBe('unchecked');
  });

  it('matches any of several things the run attested on one subject', () => {
    const low = with_(hazard, { claim: { ...hazard.body.claim, severity: 'low' } });
    expect(ownRunMatch(low, [...FACTS, low])).toBe('match');
    expect(ownRunMatch(hazard, [...FACTS, low])).toBe('match');
  });

  it('reaches the passport through provenance', () => {
    const lie = cite(with_(hazard, { claim: { ...hazard.body.claim, severity: 'none' } }));
    expect(checkProvenance(lie, att, oracle.publicKey)).toEqual({ ok: true, own_run_match: 'mismatch' });
  });
});
