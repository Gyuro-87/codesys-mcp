import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { describe, it, expect } from 'vitest';

// vu_scale_plan (src/scripts/_visu_utils.py) is plain Python without CODESYS
// objects; it runs here under a local CPython. Skipped when none is installed.
const utils = fs.readFileSync(path.join(__dirname, '../../src/scripts/_visu_utils.py'), 'utf8');
const start = utils.indexOf('def vu_scale_plan(');
const source = utils.slice(start, utils.indexOf('\ndef ', start + 1));
const python = ['python', 'python3'].find((p) => spawnSync(p, ['--version']).status === 0);

function plan(curStart: number, curEnd: number, props: Record<string, number | string>, paths: string[]): string[] | string {
  const code = `${source}
import json, sys
a = json.loads(sys.stdin.read())
try:
    print(json.dumps(vu_scale_plan(a["s"], a["e"], a["props"], a["paths"], "el")))
except ValueError as e:
    print(json.dumps(str(e)))
`;
  const r = spawnSync(python!, ['-I', '-c', code], { input: JSON.stringify({ s: curStart, e: curEnd, props, paths }), encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

const S = 'Scale.Scale start';
const E = 'Scale.Scale end';

describe.skipIf(!python)('vu_scale_plan (update: current values of the element)', () => {
  it('compares a single limit with the current other value', () => {
    expect(plan(0, 300, { [S]: 400 }, [S])).toMatch(/'Scale.Scale start' \(400.0\) must be less than 'Scale.Scale end' \(300.0\)/);
    expect(plan(200, 300, { [E]: 150 }, [E])).toMatch(/must be less than/);
    expect(plan(0, 300, { [S]: 250 }, [S])).toEqual([S]);
  });

  it('refuses an equal pair', () => {
    expect(plan(0, 100, { [S]: 50, [E]: 50 }, [E, S])).toMatch(/must be less than/);
  });

  it('orders the two writes so that no intermediate state has start >= end', () => {
    // 0..100 -> -50..-10: start first (end 100 still above), then end.
    expect(plan(0, 100, { [S]: -50, [E]: -10 }, [E, S, 'Value'])).toEqual([S, E, 'Value']);
    // 0..100 -> 200..300: end first (start 0 below), then start.
    expect(plan(0, 100, { [S]: 200, [E]: 300 }, [E, S])).toEqual([E, S]);
  });

  it('writes the main scale before the limits (meter / bar round the end to it)', () => {
    expect(plan(0, 100, { [E]: 200, 'Scale.Main scale': 40 }, ['Scale.Main scale', E])).toEqual(['Scale.Main scale', E]);
    expect(plan(0, 100, { [S]: -50, [E]: 150, 'Scale.Main scale': 50 }, ['Scale.Main scale', E, S]))
      .toEqual(['Scale.Main scale', S, E]);
  });

  it('leaves a non-number to the write, which reports it', () => {
    expect(plan(0, 100, { [S]: 'GVL.rMin' }, [S])).toEqual([S]);
  });
});
