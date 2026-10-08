import { createHmac } from 'node:crypto';

/**
 * Helios IV game clock (seasonal-content-and-mission-architecture.md §4.1).
 *
 * Compressed like an MMO day cycle; canon astronomy is unchanged:
 * - one Helios day plays as 5 h 40 m real time (half daylight, half night)
 * - one Helios year (237 days) ≈ 56 real days ≈ 8 weeks = one game season
 * - four planetary seasons of 59, 59, 59 and 60 Helios days
 *
 * 5 h 40 m does not divide 24 h, so night drifts through the real clock and
 * every time zone gets playable night windows.
 */

export const HELIOS_DAY_MS = 340 * 60 * 1000;
export const HELIOS_DAYS_PER_YEAR = 237;
/** Placeholder ids; names and what each quarter does are Aaron's to author. */
export const PLANETARY_SEASONS = ['quarter_1', 'quarter_2', 'quarter_3', 'quarter_4'] as const;
const SEASON_LENGTHS = [59, 59, 59, 60] as const;

export const TIMES_OF_DAY = ['day', 'night'] as const;
export const WEATHER = ['clear', 'solar_storm'] as const;

export type TimeOfDay = (typeof TIMES_OF_DAY)[number];
export type PlanetarySeason = (typeof PLANETARY_SEASONS)[number];
export type Weather = (typeof WEATHER)[number];

export interface Conditions {
  /** Helios days since the game season started. */
  helios_day: number;
  time_of_day: TimeOfDay;
  planetary_season: PlanetarySeason;
  weather: Weather;
}

export interface Season {
  /** Real time (epoch ms) at which Helios day 0 of this game season begins. */
  start: number;
  /** Season seed. Its sha256 is published at season start; the seed itself is not. */
  seed: string;
  /** Authored chance of a solar radiation storm on any Helios day. */
  solarStormChance: number;
}

/** When the game season ends: one Helios year after it starts. Its intel market closes then. */
export function seasonEndsAt(season: Season): number {
  return season.start + HELIOS_DAYS_PER_YEAR * HELIOS_DAY_MS;
}

export function heliosDay(season: Season, t: number): number {
  return Math.floor((t - season.start) / HELIOS_DAY_MS);
}

export function timeOfDay(season: Season, t: number): TimeOfDay {
  const into = (t - season.start) % HELIOS_DAY_MS;
  return (into + HELIOS_DAY_MS) % HELIOS_DAY_MS < HELIOS_DAY_MS / 2 ? 'day' : 'night';
}

export function planetarySeason(day: number): PlanetarySeason {
  let d = ((day % HELIOS_DAYS_PER_YEAR) + HELIOS_DAYS_PER_YEAR) % HELIOS_DAYS_PER_YEAR;
  for (const [i, len] of SEASON_LENGTHS.entries()) {
    if (d < len) return PLANETARY_SEASONS[i]!;
    d -= len;
  }
  throw new Error('unreachable');
}

/**
 * Solar radiation storm for a Helios day, rolled from the season seed
 * (§4.2). Deterministic, so a restart or a replay gives the same weather.
 * The STA forecast (one day ahead) is a server-side visibility rule, not
 * part of this function.
 */
export function weatherOn(season: Season, day: number): Weather {
  const roll = createHmac('sha256', season.seed).update(`solar_storm:${day}`).digest().readUInt32BE(0) / 2 ** 32;
  return roll < season.solarStormChance ? 'solar_storm' : 'clear';
}

export function conditionsAt(season: Season, t: number): Conditions {
  const day = heliosDay(season, t);
  return { helios_day: day, time_of_day: timeOfDay(season, t), planetary_season: planetarySeason(day), weather: weatherOn(season, day) };
}

/** Earliest time at or after `t` when the time of day is `want`. For "wait until night". */
export function nextTimeOfDay(season: Season, t: number, want: TimeOfDay): number {
  if (timeOfDay(season, t) === want) return t;
  const dayStart = season.start + heliosDay(season, t) * HELIOS_DAY_MS;
  return want === 'night' ? dayStart + HELIOS_DAY_MS / 2 : dayStart + HELIOS_DAY_MS;
}

/**
 * A playtest clock: game time runs `scale` times faster than real time from
 * the anchor. At 60, a Helios day (5 h 40 m) passes in under 6 minutes.
 * Everything reads time through `now()`, so the calendar, travel, hold
 * windows and deadlines all scale together and stay consistent.
 */
export function scaledClock(realNow: () => number, scale: number, anchor: { real: number; game: number } = { real: realNow(), game: realNow() }): () => number {
  if (!(scale > 0)) throw new Error('scale must be positive');
  return () => anchor.game + Math.floor((realNow() - anchor.real) * scale);
}
