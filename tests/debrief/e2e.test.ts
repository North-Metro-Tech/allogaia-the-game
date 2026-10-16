import { DEFAULT_TRUST, minStake } from '../../src/broker/trust';
import { describe, expect, it } from 'vitest';
import { claimFact, listingDrafts, sealBundle } from '../../src/debrief/listing';
import { renderFieldReport } from '../../src/debrief/report';
import { readPacket } from '../../src/intel/packet';
import { MET, playedRun, playerKey, stack } from '../helpers/stack';
import { PLAYER, world } from '../helpers/world';

/**
 * NOR-514's acceptance path, through the real Gate, DM log, route engine, stash and broker:
 * a run resolves; the debrief attests it, writes its graph update and reports it; the agent
 * drafts; the player bundles, signs and lists; a buyer buys and reads the packets.
 */
describe('from a run to a sale', () => {
  it('works end to end, with every listed claim matching the run', () => {
    const s = playedRun(stack(), MET);
    s.wait(1);
    expect(s.errors).toEqual([]);

    // 1. Oracle-attested outcome, graph update, field report.
    const att = s.debrief.attestation(MET, PLAYER)!;
    expect(att).toMatchObject({ mission_id: MET, tier: 'partial_success' });
    expect(s.graph.writes.get(MET)!.facts).toHaveLength(3);
    expect(renderFieldReport(s.debrief.report(MET, PLAYER)!, world)).toContain('Outcome: PARTIAL SUCCESS (withdrew).');

    // 2. The agent drafts what it was told (the Gate allows only that), in the debrief phase.
    const told = s.session.missions.get(MET)!.observed;
    const claims = [...told].map((k) => {
      const [node_id, time_of_day, weather, intel_class, hazard_code] = k.split(':');
      return { kind: 'observation', node_id, time_of_day, weather, claim: { intel_class, hazard_code, severity: 'high' } };
    });
    expect(s.call('draft_intel_listing', { mission_id: MET, claims, ask_price: 30, bond: 0 }).ok).toBe(true);

    // 3. The player bundles the draft against the attestation, adds colour, signs and lists.
    const draft = s.debrief.draft(MET, PLAYER)!;
    const bundles = listingDrafts(att, draft.claims.map(claimFact), { price: draft.ask_price, issued_at: s.clock.t, untrustedColour: 'Bring a mask.' });
    if (!bundles.ok) throw new Error(bundles.reason);
    // A listing bonds at least the minimum stake (half the price by default), so the seller needs credits.
    s.broker.fund(PLAYER, 100, 'opening:player');
    const seller = s.broker.client(PLAYER);
    for (const d of bundles.drafts) {
      const listed = seller.list({ packets: sealBundle(d, att, playerKey.privateKey), price: d.price, stake: minStake(d.price, DEFAULT_TRUST.minStakeBps) });
      if (!listed.ok) throw new Error(listed.reason);
      expect(listed.listing.own_run_match).toBe('match');
    }
    expect(s.rejects).toEqual([]);

    // 4. A buyer buys, and every packet passes the strict reader, colour outside the body.
    s.broker.fund('player_buyer', 100, 'opening:buyer');
    const buyer = s.broker.client('player_buyer');
    const seen = buyer.browse();
    if (!seen.ok) throw new Error(seen.reason);
    expect(seen.listings).toHaveLength(bundles.drafts.length);
    for (const l of seen.listings) {
      const receipt = buyer.buy({ listing_id: l.listing_id, mission_id: 'msn_buyerrun01', max_price: 30 });
      if (!receipt.ok) throw new Error(receipt.reason);
      for (const wire of receipt.packets) {
        const read = readPacket(wire, () => {});
        if (!read.ok) throw new Error(read.reason);
        expect(read.packet.colour).toBe('Bring a mask.');
        expect(JSON.stringify(read.packet.body)).not.toContain('mask');
      }
    }
  });

  it('is deterministic: the same calls on the same clock give the same attestation, graph write, market log and report', () => {
    const run = () => {
      const s = playedRun(stack(), MET);
      s.wait(1);
      return { att: s.broker.attestation(MET), graph: s.graph.writes.get(MET), report: renderFieldReport(s.debrief.report(MET, PLAYER)!, world), market: s.broker.snapshot() };
    };
    expect(run()).toEqual(run());
  });
});
