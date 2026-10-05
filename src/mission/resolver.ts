import { createHash, createHmac } from 'node:crypto';
import type { OutcomeTier } from './events';
import type { MissionState, Resolve } from './machine';

/**
 * Seed commit and reveal (mission-structure-spec.md §5). The seed is derived
 * from a server secret, so it never needs to be stored before resolution:
 * the log holds only its hash until `mission_resolved` reveals it.
 */
export function seedFor(secret: string, missionId: string): string {
  return createHmac('sha256', secret).update(missionId).digest('hex');
}

export function commit(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

/** A uniform [0, 1) roll per label, reproducible from the seed. */
function roll(seed: string, label: string): number {
  return createHmac('sha256', seed).update(label).digest().readUInt32BE(0) / 2 ** 32;
}

// PLACEHOLDER BALANCE. These numbers only make the loop resolve. The real
// resolver weighs world state, loadout coverage and verified intel, and its
// numbers come from the economy simulation (NOR-520), not from here.
const OPTION_BONUS = { cautious: 0.1, balanced: 0, committed: -0.1, withdraw: 0 } as const;

export function placeholderResolver(secret: string): Resolve {
  return (s: MissionState) => {
    const seed = seedFor(secret, s.mission_id);
    const withdrew = s.decisions.some((d) => d.option === 'withdraw');
    const scores = s.decisions.map((d) => roll(seed, d.point) + OPTION_BONUS[d.option]);
    const mean = scores.reduce((a, b) => a + b, 0) / Math.max(scores.length, 1);
    let tier: OutcomeTier;
    if (withdrew) tier = mean >= 0.5 ? 'partial_success' : 'failure'; // Withdraw: Partial at best (spec §5)
    else if (mean >= 0.85) tier = 'critical_success';
    else if (mean >= 0.6) tier = 'success';
    else if (mean >= 0.4) tier = 'partial_success';
    else if (mean >= 0.15) tier = 'failure';
    else tier = 'critical_failure';
    return { tier, seed };
  };
}
