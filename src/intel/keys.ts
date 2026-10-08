import { createHash, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';

/**
 * Ed25519 keys and signatures for intel packets and mission attestations
 * (NOR-502). Keys and signatures travel as unpadded base64url, and only in
 * their canonical spelling: the last character may not carry stray bits, so
 * one key or signature has exactly one string. Ed25519 is deterministic, so
 * a browser signing through WebCrypto produces the same bytes as this module.
 */

/** A raw 32-byte Ed25519 public key. 43 characters; the last one carries 2 zero bits. */
export const PublicKey = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
/** A 64-byte Ed25519 signature. 86 characters; the last one carries 4 zero bits. */
export const Signature = z.string().regex(/^[A-Za-z0-9_-]{85}[AQgw]$/);
export const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);

export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

export function generateSigningKey(): { privateKey: KeyObject; publicKey: string } {
  const { privateKey } = generateKeyPairSync('ed25519');
  return { privateKey, publicKey: publicKeyOf(privateKey) };
}

/** The base64url public key that verifies what this private key signs. */
export function publicKeyOf(privateKey: KeyObject): string {
  if (privateKey.asymmetricKeyType !== 'ed25519' || privateKey.type !== 'private') throw new Error('an Ed25519 private key is required');
  return createPublicKey(privateKey).export({ format: 'jwk' }).x!;
}

export function signText(text: string, privateKey: KeyObject): string {
  publicKeyOf(privateKey);
  return sign(null, Buffer.from(text, 'utf8'), privateKey).toString('base64url');
}

/** Never throws: a key or signature that cannot be used is simply not a valid signature. */
export function verifyText(text: string, publicKey: string, signature: string): boolean {
  if (!PublicKey.safeParse(publicKey).success || !Signature.safeParse(signature).success) return false;
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' });
    return verify(null, Buffer.from(text, 'utf8'), key, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}
