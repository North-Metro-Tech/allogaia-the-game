import { z } from 'zod';

// Server-issued opaque ids. The pattern stops prose riding in an id; the
// authorisation layer then rejects any id the session did not issue.
const id = <P extends string>(prefix: P) => z.string().regex(new RegExp(`^${prefix}_[a-z0-9]{8,26}$`));

export const Ids = {
  call: id('call'),
  mission: id('msn'),
  listing: id('lst'),
  packet: id('pkt'),
  observation: id('obs'),
  approval: id('apr'),
  rule: id('rule'),
  draft: id('dft'),
  lore: id('lore'),
  season: id('ssn'),
} as const;
