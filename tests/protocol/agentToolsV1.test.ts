import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { parseToolCallV1, PROTOCOL_V1, ToolCallV1, ToolResultV1 } from '../../src/protocol/agentToolsV1';

const dir = new URL('../../schema/agent-tools/v1/', import.meta.url);
const generated = {
  'tool-call.schema.json': z.toJSONSchema(ToolCallV1),
  'tool-result.schema.json': z.toJSONSchema(ToolResultV1),
};
const call = (tool: string, args: unknown) => ({ protocol: PROTOCOL_V1, call_id: 'call_abcd1234', tool, args });
const M = 'msn_hollow0001';

type Node = Record<string, unknown> & { type?: unknown; pattern?: unknown; enum?: unknown; const?: unknown };
function looseStrings(schema: unknown): string[] {
  const out: string[] = [];
  const walk = (n: unknown, path: string): void => {
    if (Array.isArray(n)) return n.forEach((x, i) => walk(x, `${path}[${i}]`));
    if (typeof n !== 'object' || n === null) return;
    const node = n as Node;
    if (node.type === 'string' && !node.pattern && !node.enum && node.const === undefined) out.push(path);
    for (const [k, v] of Object.entries(node)) walk(v, `${path}.${k}`);
  };
  walk(schema, '$');
  return out;
}

describe('v1 published JSON Schema', () => {
  it.each(Object.entries(generated))('%s matches the code (npm run schema:gen)', (file, schema) => {
    const text = `${JSON.stringify(schema, null, 2)}\n`;
    if (process.env.UPDATE_SCHEMA) writeFileSync(new URL(file, dir), text);
    expect(readFileSync(new URL(file, dir), 'utf8')).toBe(text);
  });

  it('agent-sent calls contain no unconstrained string anywhere', () => {
    expect(looseStrings(generated['tool-call.schema.json'])).toEqual([]);
  });

  it('the only free text the agent receives is oracle-authored', () => {
    const loose = looseStrings(generated['tool-result.schema.json']);
    expect(loose.length).toBeGreaterThan(0);
    expect(loose.every((p) => p.endsWith('.oracle_text'))).toBe(true);
  });
});

describe('v1 calls', () => {
  it.each([
    ['set_departure', { mission_id: M, depart: 'night' }],
    ['look', { mission_id: M }],
    ['choose_branch', { mission_id: M, branch_id: 'br_2x1', approval_id: 'apr_9z8y7x6w' }],
    ['list_stash', { mission_id: M }],
    ['craft', { mission_id: M, recipe_id: 'rcp_lift_brace', count: 2 }],
    ['set_kit', { mission_id: M, kit: [{ recipe_id: 'rcp_lift_brace', count: 1 }, { recipe_id: 'rcp_dream_ward', count: 2 }] }],
    ['draft_intel_listing', {
      mission_id: M, ask_price: 40, bond: 10,
      claims: [
        { kind: 'observation', node_id: 'node_red_sand_sea', time_of_day: 'night', weather: 'clear', claim: { intel_class: 'environment', hazard_code: 'thermal_extreme', severity: 'high' } },
      ],
    }],
  ])('accepts %s', (tool, args) => {
    expect(parseToolCallV1(call(tool, args)).ok).toBe(true);
  });

  it.each([
    ['the agent claiming a standing order', call('choose_branch', { mission_id: M, branch_id: 'br_2x1', authority: { kind: 'standing_order', rule_id: 'rule_x1234567' } })],
    ['prose in a branch id', call('choose_branch', { mission_id: M, branch_id: 'br_take the vault', approval_id: 'apr_9z8y7x6w' })],
    ['a v0 generic option', call('choose_branch', { mission_id: M, option: 'committed', approval_id: 'apr_9z8y7x6w' })],
    ['relics, which are not in the MVP', call('test_relic', { mission_id: M, relic_id: 'relic_hollow_lens', action: 'study' })],
    ['crafting past the per-prep cap in one call', call('craft', { mission_id: M, recipe_id: 'rcp_lift_brace', count: 5 })],
    ['a material packed as kit', call('set_kit', { mission_id: M, kit: [{ recipe_id: 'mat_scrap_alloy', count: 1 }] })],
    ['prose in a recipe id', call('craft', { mission_id: M, recipe_id: 'rcp_one that wins', count: 1 })],
    ['a claim without its conditions', call('draft_intel_listing', { mission_id: M, ask_price: 1, bond: 0, claims: [{ kind: 'observation', node_id: 'node_red_sand_sea', claim: { intel_class: 'environment', hazard_code: 'sandstorm', severity: 'low' } }] })],
    ['a v0 call on the v1 protocol', call('submit_decision', { mission_id: M, decision_point: 'approach', option: 'cautious', authority: { kind: 'player_approval', approval_id: 'apr_9z8y7x6w' } })],
  ])('rejects %s', (_label, raw) => {
    expect(parseToolCallV1(raw)).toEqual({ ok: false, error: 'invalid_schema' });
  });
});
