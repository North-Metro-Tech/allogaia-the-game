import { createHash, createHmac } from 'node:crypto';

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
