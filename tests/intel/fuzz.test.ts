import { describe, expect, it } from 'vitest';
import { HELIOS_DAYS_PER_YEAR, TIMES_OF_DAY, WEATHER } from '../../src/content/calendar';
import { MAX_EXITS } from '../../src/content/world';
import { RISK } from '../../src/mission/route/events';
import { COLOUR_MAX, encodePacket, MAX_PACKET_BYTES, packetId, readPacket, signPacket, type FactT, type PacketDrop, type PacketT } from '../../src/intel/packet';
import { HAZARD_CODES, INTEL_CLASSES, SEVERITIES } from '../../src/protocol/vocab';
import { author } from './fixtures';

/**
 * Seeded fuzzing of `readPacket` (NOR-502): it never throws, logs every drop,
 * accepts every valid packet, and accepts nothing else. A failure prints the
 * seed and case number; rerun with FUZZ_SEED to reproduce.
 */

const SEED = Number(process.env.FUZZ_SEED ?? 0x5eed502);
const CASES = Number(process.env.FUZZ_CASES ?? 2_000);

function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)]!;
  return { next, int, pick };
}
type Rng = ReturnType<typeof rng>;

const ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';
const word = (r: Rng, min: number, max: number, alphabet = ALNUM) => Array.from({ length: r.int(min, max) }, () => r.pick([...alphabet])).join('');
const nodeId = (r: Rng) => `node_${word(r, 2, 40, `${ALNUM}_`)}`;

/** Characters a colour may hold, single and paired: ASCII including quotes and backslash, accents, CJK, emoji. */
const COLOUR_CHARS = [...' !"#$%&\'()*+,-./09:;<=>?@AZ[\\]^_`az{|}~', 'é', 'ß', 'Ж', '夜', '漢', '危', '🦂', '🌩', '\u{1F9ED}'];

function colour(r: Rng): string | undefined {
  if (r.next() < 0.4) return undefined;
  const want = r.int(1, COLOUR_MAX);
  let s = '';
  while (s.length < want) {
    const c = r.pick(COLOUR_CHARS);
    if (s.length + c.length > COLOUR_MAX) break;
    s += c;
  }
  return s || 'x';
}

const where = (r: Rng) => ({ node_id: nodeId(r), time_of_day: r.pick(TIMES_OF_DAY), weather: r.pick(WEATHER) });

function fact(r: Rng): FactT {
  switch (r.int(0, 4)) {
    case 0: {
      const node_id = nodeId(r);
      const to = [...new Set(Array.from({ length: r.int(1, MAX_EXITS) }, () => nodeId(r)))].filter((n) => n !== node_id).sort();
      return { intel_type: 'location', body: { node_id, exits: (to.length ? to : [`${node_id}x`]).map((t) => ({ to: t, travel_min: r.int(0, 1440) })) } };
    }
    case 1:
      return { intel_type: 'event', body: { helios_day: r.int(0, HELIOS_DAYS_PER_YEAR - 1), weather: r.pick(WEATHER) } };
    case 2: {
      const intel_class = r.pick(INTEL_CLASSES);
      return { intel_type: 'hazard', body: { ...where(r), claim: { intel_class, hazard_code: r.pick(HAZARD_CODES[intel_class]), severity: r.pick(SEVERITIES) } as never } };
    }
    case 3:
      return { intel_type: 'price', body: { item_id: `${r.pick(['mat', 'rcp'])}_${word(r, 2, 40)}`, credits: r.int(0, 1_000_000) } };
    default:
      return { intel_type: 'warning', body: { ...where(r), risk: r.pick(RISK) } };
  }
}

function packet(r: Rng): PacketT {
  return signPacket(
    { season_id: `ssn_${word(r, 8, 26)}`, attestation_ref: word(r, 64, 64, '0123456789abcdef'), issued_at: r.int(0, 2 ** 45), colour: colour(r), ...fact(r) },
    author.privateKey,
  );
}

const FIELD_NAMES = ['format', 'season_id', 'author_key', 'attestation_ref', 'issued_at', 'colour', 'intel_type', 'body', 'sig', 'node_id', 'exits', 'claim', 'severity', '__proto__', 'constructor'];

function json(r: Rng, depth = 0): unknown {
  const k = r.int(0, depth > 3 ? 4 : 7);
  switch (k) {
    case 0:
      return null;
    case 1:
      return r.next() < 0.5;
    case 2:
      return r.pick([0, -1, 1.5, 2 ** 53, -(2 ** 60), 1e308, r.int(-1e9, 1e9)]);
    case 3:
      return r.pick(['', 'hazard', 'allogaia.intel-packet/0', 'ssn_hollow0001', 'a'.repeat(64), '‮', '\ud800', word(r, 0, 30)]);
    case 4:
      return word(r, 0, 10);
    case 5:
      return Array.from({ length: r.int(0, 4) }, () => json(r, depth + 1));
    default:
      return Object.fromEntries(Array.from({ length: r.int(0, 6) }, () => [r.next() < 0.7 ? r.pick(FIELD_NAMES) : word(r, 1, 8), json(r, depth + 1)]));
  }
}

function mutateBytes(r: Rng, b: Uint8Array): Uint8Array {
  const out = [...b];
  for (let n = r.int(1, 3); n > 0; n--) {
    const i = r.int(0, Math.max(0, out.length - 1));
    switch (r.int(0, 5)) {
      case 0:
        out[i] = out[i]! ^ (1 << r.int(0, 7));
        break;
      case 1:
        out.splice(i, 1);
        break;
      case 2:
        out.splice(i, 0, r.int(0, 255));
        break;
      case 3: {
        const j = r.int(0, out.length - 1);
        [out[i], out[j]] = [out[j]!, out[i]!];
        break;
      }
      case 4:
        out.length = i;
        break;
      default:
        out.splice(i, 0, ...out.slice(r.int(0, out.length - 1)).slice(0, r.int(1, 20)));
    }
  }
  return Uint8Array.from(out);
}

/** Replaces, deletes or adds one field somewhere in the packet, then spells it canonically. */
function mutateField(r: Rng, p: PacketT): string {
  const o = structuredClone(p) as unknown as Record<string, unknown>;
  const objects: Record<string, unknown>[] = [];
  const collect = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(collect);
    else if (v && typeof v === 'object') {
      objects.push(v as Record<string, unknown>);
      Object.values(v).forEach(collect);
    }
  };
  collect(o);
  const target = r.pick(objects);
  const keys = Object.keys(target);
  const key = r.next() < 0.15 || keys.length === 0 ? r.pick(FIELD_NAMES) : r.pick(keys);
  if (r.next() < 0.2) delete target[key];
  else target[key] = json(r);
  return encodePacket(o as unknown as PacketT);
}

/** The same packet, spelled another way: keys reordered, whitespace added, or a character escaped. */
function respell(r: Rng, p: PacketT): string {
  const text = encodePacket(p);
  switch (r.int(0, 2)) {
    case 0: {
      const shuffle = (v: unknown): unknown => {
        if (Array.isArray(v)) return v.map(shuffle);
        if (!v || typeof v !== 'object') return v;
        const entries = Object.entries(v).map(([k, x]) => [k, shuffle(x)] as const);
        for (let i = entries.length - 1; i > 0; i--) {
          const j = r.int(0, i);
          [entries[i], entries[j]] = [entries[j]!, entries[i]!];
        }
        return Object.fromEntries(entries);
      };
      const out = JSON.stringify(shuffle(p));
      return out === text ? ` ${text}` : out;
    }
    case 1: {
      // After a comma, colon or bracket that is not inside a string.
      const at: number[] = [];
      let inString = false;
      for (let i = 0; i < text.length; i++) {
        if (text[i] === '\\' && inString) i++;
        else if (text[i] === '"') inString = !inString;
        else if (!inString && ',:{['.includes(text[i]!)) at.push(i + 1);
      }
      const i = r.pick(at);
      return text.slice(0, i) + r.pick([' ', '\n', '\t', '\r']) + text.slice(i);
    }
    default: {
      const value = r.pick([p.format, p.season_id, p.intel_type]);
      const c = r.int(0, value.length - 1);
      const escaped = `${value.slice(0, c)}\\u${value.charCodeAt(c).toString(16).padStart(4, '0')}${value.slice(c + 1)}`;
      return text.replace(`"${value}"`, `"${escaped}"`);
    }
  }
}

function read(raw: Uint8Array | string) {
  const drops: PacketDrop[] = [];
  const result = readPacket(raw, (e) => drops.push(e));
  expect(drops.length).toBe(result.ok ? 0 : 1);
  if (!result.ok) expect(drops[0]!.reason).toBe(result.reason);
  return result;
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const enc = new TextEncoder();

function forCases(name: string, body: (r: Rng, i: number) => void) {
  it(name, () => {
    const r = rng(SEED ^ [...name].reduce((h, c) => Math.imul(h, 31) + c.charCodeAt(0), 7));
    for (let i = 0; i < CASES; i++) {
      try {
        body(r, i);
      } catch (err) {
        throw new Error(`case ${i} (FUZZ_SEED=${SEED}): ${(err as Error).message}`, { cause: err });
      }
    }
  }, 30_000);
}

describe('readPacket under fuzzing', () => {
  forCases('accepts every valid packet, unchanged, from bytes or text', (r) => {
    const p = packet(r);
    const text = encodePacket(p);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_PACKET_BYTES);
    const fromBytes = read(enc.encode(text));
    expect(fromBytes).toEqual({ ok: true, packet: p, packet_id: packetId(p) });
    expect(read(text)).toEqual(fromBytes);
  });

  forCases('drops random bytes without throwing', (r) => {
    const big = r.next() < 0.05;
    const bytes = Uint8Array.from({ length: big ? r.int(MAX_PACKET_BYTES + 1, MAX_PACKET_BYTES * 2) : r.int(0, 600) }, () => r.int(0, 255));
    expect(read(bytes).ok).toBe(false);
  });

  forCases('drops random JSON without throwing', (r) => {
    const v = json(r);
    expect(read(JSON.stringify(v) ?? 'undefined').ok).toBe(false);
  });

  forCases('accepts no byte-level mutation of a valid packet', (r) => {
    const original = enc.encode(encodePacket(packet(r)));
    const mutated = mutateBytes(r, original);
    const result = read(mutated);
    if (result.ok) expect(same(mutated, original)).toBe(true);
  });

  forCases('drops every other spelling of a valid packet as not canonical', (r) => {
    expect(read(respell(r, packet(r)))).toEqual({ ok: false, reason: 'not_canonical' });
  });

  forCases('accepts no field-level mutation of a valid packet', (r) => {
    const p = packet(r);
    const mutated = mutateField(r, p);
    const result = read(mutated);
    if (result.ok) expect(mutated).toBe(encodePacket(p));
  });
});
