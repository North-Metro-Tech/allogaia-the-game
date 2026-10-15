import { createPrivateKey, type KeyObject } from 'node:crypto';
import { publicKeyOf, sha256 } from '../intel/keys';

/**
 * Seeded randomness for the trust-layer simulation (NOR-508). Everything a run
 * draws, keys included, comes from its seed, so the same seed gives the same
 * events, the same signatures and the same metrics.
 */

/** mulberry32: small, fast, and identical on every platform. */
export class Rng {
  private s: number;
  constructor(seed: string) {
    this.s = parseInt(sha256(seed).slice(0, 8), 16) >>> 0;
  }
  /** [0, 1). */
  next(): number {
    let t = (this.s = (this.s + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
  pick<T>(xs: readonly T[]): T {
    return xs[this.int(xs.length)]!;
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  /** A new shuffled copy. */
  shuffle<T>(xs: readonly T[]): T[] {
    const a = [...xs];
    for (let i = a.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      [a[i], a[j]] = [a[j]!, a[i]!];
    }
    return a;
  }
}

/** PKCS#8 DER prefix for a raw 32-byte Ed25519 seed (RFC 8410). */
const ED25519_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');

/** An Ed25519 key derived from a label, so a seed reproduces every key and signature. */
export function seededKey(label: string): { privateKey: KeyObject; publicKey: string } {
  const privateKey = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, Buffer.from(sha256(label), 'hex')]), format: 'der', type: 'pkcs8' });
  return { privateKey, publicKey: publicKeyOf(privateKey) };
}
