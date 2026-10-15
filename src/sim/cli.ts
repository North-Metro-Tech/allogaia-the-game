import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderChart, renderReport } from './report';
import { DEFAULT_SIM, runSim } from './run';

/**
 * Headless entry point (NOR-508): `npm run sim -- --seeds a,b --days 20 --out sim/results [--sale-weight 0]`.
 * Writes, per seed, `result.json`, `report.md` and `chart.svg` under `<out>/<seed>/`. Commit them:
 * the same seed and config reproduce them byte for byte.
 */

const args = process.argv.slice(2);
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};
const seeds = opt('seeds', 'allogaia-01').split(',').filter(Boolean);
const days = Number(opt('days', String(DEFAULT_SIM.days)));
const out = opt('out', 'sim/results');
const saleWeight = opt('sale-weight', '');
if (!Number.isInteger(days) || days < 1) throw new Error('--days must be a positive integer');
for (const seed of seeds) {
  if (!/^[a-z0-9-]{1,40}$/.test(seed)) throw new Error(`bad seed ${seed}: use [a-z0-9-]`);
  const t = Date.now();
  const result = runSim({ ...DEFAULT_SIM, days, seed, ...(saleWeight ? { weights: { sale: Number(saleWeight) } } : {}) });
  const dir = join(out, seed);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  writeFileSync(join(dir, 'chart.svg'), renderChart(result));
  writeFileSync(join(dir, 'report.md'), renderReport(result, 'chart.svg'));
  console.log(`${seed}: ${dir} (${Math.round((Date.now() - t) / 1000)} s)`);
}
