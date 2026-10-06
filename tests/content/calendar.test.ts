import { describe, expect, it } from 'vitest';
import { conditionsAt, HELIOS_DAY_MS, nextTimeOfDay, planetarySeason, timeOfDay, weatherOn, type Season } from '../../src/content/calendar';

const H = 60 * 60 * 1000;
const S: Season = { start: Date.UTC(2026, 9, 6), seed: 'season-1-seed', solarStormChance: 0.15 };

describe('Helios IV game clock', () => {
  it('a Helios day is 5 h 40 m: day for the first half, night for the second', () => {
    expect(HELIOS_DAY_MS).toBe(5 * H + 40 * 60 * 1000);
    expect(timeOfDay(S, S.start)).toBe('day');
    expect(timeOfDay(S, S.start + 2.8 * H)).toBe('day');
    expect(timeOfDay(S, S.start + 2.9 * H)).toBe('night');
    expect(timeOfDay(S, S.start + HELIOS_DAY_MS)).toBe('day');
  });

  it('one Helios year (237 days) is about 8 weeks: one game season', () => {
    const days = (237 * HELIOS_DAY_MS) / (24 * H);
    expect(days).toBeGreaterThan(55);
    expect(days).toBeLessThan(57);
  });

  it('four planetary seasons of 59, 59, 59, 60 days, wrapping each year', () => {
    expect([0, 58, 59, 117, 118, 176, 177, 236, 237].map(planetarySeason)).toEqual([
      'quarter_1', 'quarter_1', 'quarter_2', 'quarter_2', 'quarter_3', 'quarter_3', 'quarter_4', 'quarter_4', 'quarter_1',
    ]);
  });

  it('night drifts through the real clock, so every time zone gets night at playable hours', () => {
    const nightStartHours = new Set<number>();
    for (let d = 0; d < 14; d++) nightStartHours.add(new Date(S.start + d * HELIOS_DAY_MS + HELIOS_DAY_MS / 2).getUTCHours());
    expect(nightStartHours.size).toBeGreaterThanOrEqual(12);
  });

  it('nextTimeOfDay waits for the next window, or returns now if already in it', () => {
    const noon = S.start + H;
    expect(timeOfDay(S, nextTimeOfDay(S, noon, 'night'))).toBe('night');
    expect(nextTimeOfDay(S, noon, 'night')).toBe(S.start + HELIOS_DAY_MS / 2);
    expect(nextTimeOfDay(S, noon, 'day')).toBe(noon);
    expect(nextTimeOfDay(S, S.start + 3 * H, 'day')).toBe(S.start + HELIOS_DAY_MS);
  });
});

describe('solar radiation storms', () => {
  it('are deterministic from the season seed', () => {
    const a = Array.from({ length: 50 }, (_, d) => weatherOn(S, d));
    expect(Array.from({ length: 50 }, (_, d) => weatherOn(S, d))).toEqual(a);
    expect(Array.from({ length: 50 }, (_, d) => weatherOn({ ...S, seed: 'other' }, d))).not.toEqual(a);
  });

  it('occur at roughly the authored rate', () => {
    const storms = Array.from({ length: 2000 }, (_, d) => weatherOn(S, d)).filter((w) => w === 'solar_storm').length;
    expect(storms / 2000).toBeGreaterThan(0.12);
    expect(storms / 2000).toBeLessThan(0.18);
  });

  it('conditionsAt combines it all', () => {
    expect(conditionsAt(S, S.start + 3 * H)).toMatchObject({ helios_day: 0, time_of_day: 'night', planetary_season: 'quarter_1' });
  });
});
