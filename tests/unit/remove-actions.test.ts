import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { describe, it, expect } from 'vitest';
import { prepareUpdates, shapeElement, formatUpdateResult, VisuValidationError, type UpdateElementSpec, type RawElement } from '../../src/visu';

function problems(specs: UpdateElementSpec[]): string[] {
  try {
    prepareUpdates(specs);
    return [];
  } catch (err) {
    if (err instanceof VisuValidationError) return err.problems;
    throw err;
  }
}

describe('removeActions validation (TS side)', () => {
  it('accepts a removal alone and passes it to the script', () => {
    const out = prepareUpdates([{ element: 'btn', removeActions: [{ event: 'OnMouseClick', index: 1, type: 'STSnippetInputAction' }] }]);
    expect(out[0].removeActions).toEqual([{ event: 'OnMouseClick', index: 1, type: 'STSnippetInputAction' }]);
  });

  it('refuses a bad index, a missing type, an unknown event and a duplicate', () => {
    const p = problems([{
      element: 'btn',
      removeActions: [
        { event: 'OnMouseClick', index: -1, type: 'X' },
        { event: 'OnMouseClick', index: 1.5, type: 'X' },
        { event: 'OnMouseClick', index: 0, type: '' },
        { event: 'OnClick' as never, index: 0, type: 'X' },
        { event: 'OnMouseClick', index: 2, type: 'X' },
        { event: 'OnMouseClick', index: 2, type: 'X' },
      ],
    }]);
    expect(p.join('\n')).toMatch(/removeActions\[0\]: index must be an integer >= 0/);
    expect(p.join('\n')).toMatch(/removeActions\[1\]: index must be an integer >= 0/);
    expect(p.join('\n')).toMatch(/removeActions\[2\]: 'type' .* is required/);
    expect(p.join('\n')).toMatch(/removeActions\[3\]: unknown event 'OnClick'/);
    expect(p.join('\n')).toMatch(/removeActions\[5\]: OnMouseClick\[2\] listed twice/);
  });

  it('keeps the action index when shaping an element for get_visualization', () => {
    const raw = {
      uid: 'u', index: 0, id: 0, typeName: 'VisuFbElemButton', elementName: 'Button', shape: null, name: 'btn',
      x: 0, y: 0, width: 10, height: 10, properties: {},
      inputEvents: [{ event: 'OnMouseClick', actions: [
        { index: 0, type: 'STSnippetInputAction', text: 'a := 1;' },
        { index: 1, type: 'ChangeVisuInputAction', text: 'VIS_Main' },
      ] }],
    } as unknown as RawElement;
    const out = shapeElement(raw, false) as { inputEvents: Array<{ actions: Array<{ index: number }> }> };
    expect(out.inputEvents[0].actions.map((a) => a.index)).toEqual([0, 1]);
  });

  it('shows a removed action as (removed), in a dry run as (would be removed)', () => {
    const removed = { field: 'action.OnMouseClick[1]', old: 'STSnippetInputAction: iC := 99;', new: null, removed: true };
    const base = { path: 'A/VIS', saved: true, backup: 'b', compileRecommended: true };
    const real = formatUpdateResult({ ...base, dryRun: false, updated: [{ uid: 'u', element: 'btn', changes: [removed] }] });
    expect(real).toContain('action.OnMouseClick[1]: "STSnippetInputAction: iC := 99;" (removed)');
    expect(real).not.toContain('null');
    const dry = formatUpdateResult({ ...base, dryRun: true, saved: false, backup: null, updated: [{ uid: 'u', element: 'btn', changes: [removed] }] });
    expect(dry).toContain('action.OnMouseClick[1]: "STSnippetInputAction: iC := 99;" (would be removed)');
    const warned = formatUpdateResult({ ...base, dryRun: false, updated: [{ uid: 'u', element: 'btn', changes: [
      { ...removed, old: 'OpenDialogInputAction: DLG', warning: 'only the backup brings it back' }] }] });
    expect(warned).toContain('(removed)  WARNING: only the backup brings it back');
  });
});

// The planning functions are plain Python; they run here under a local CPython (skipped without one).
const utils = fs.readFileSync(path.join(__dirname, '../../src/scripts/_visu_utils.py'), 'utf8');
const from = utils.indexOf('VU_CREATABLE_ACTIONS = ');
const source = utils.slice(from, utils.indexOf('def vu_remove_actions(', from));
const python = ['python', 'python3'].find((p) => spawnSync(p, ['--version']).status === 0);

function py(expr: string, input: unknown): unknown {
  const code = `${source}
import json, sys
a = json.loads(sys.stdin.read())
try:
    print(json.dumps(${expr}))
except ValueError as e:
    print(json.dumps({"error": str(e)}))
`;
  const r = spawnSync(python!, ['-I', '-c', code], { input: JSON.stringify(input), encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

const EVENTS = [
  { event: 'OnMouseClick', actions: [
    { index: 0, type: 'STSnippetInputAction', text: 'iB := iB + 1;' },
    { index: 1, type: 'STSnippetInputAction', text: 'iC := iC + 1;' },
    { index: 2, type: 'ChangeVisuInputAction', text: 'VIS_Main' },
  ] },
  { event: 'OnMouseDown', actions: [{ index: 0, type: 'OpenDialogInputAction', text: 'DLG' }] },
];

describe.skipIf(!python)('vu_remove_plan / vu_expected_events / vu_remove_changes', () => {
  it('plans the removal of the middle action and keeps the others in order', () => {
    const r = py('vu_remove_plan(a["e"], a["r"], "btn")', { e: EVENTS, r: [{ event: 'OnMouseClick', index: 1, type: 'STSnippetInputAction' }] });
    expect(r).toEqual([{ OnMouseClick: [1] }, [['OnMouseClick', 1, 'STSnippetInputAction', 'iC := iC + 1;']]]);
    const ex = py('vu_expected_events(a["e"], a["p"])', { e: EVENTS, p: { OnMouseClick: [1] } });
    expect(ex).toEqual([
      ['OnMouseClick', [['STSnippetInputAction', 'iB := iB + 1;'], ['ChangeVisuInputAction', 'VIS_Main']]],
      ['OnMouseDown', [['OpenDialogInputAction', 'DLG']]],
    ]);
  });

  it('leaves no empty event after removing its last action', () => {
    const ex = py('vu_expected_events(a["e"], a["p"])', { e: EVENTS, p: { OnMouseDown: [0] } }) as Array<[string]>;
    expect(ex.map((x) => x[0])).toEqual(['OnMouseClick']);
  });

  it('refuses a wrong type, an index out of range, a duplicate and a missing event, listing all', () => {
    const r = py('vu_remove_plan(a["e"], a["r"], "btn")', { e: EVENTS, r: [
      { event: 'OnMouseClick', index: 0, type: 'ChangeVisuInputAction' },
      { event: 'OnMouseClick', index: 3, type: 'STSnippetInputAction' },
      { event: 'OnMouseClick', index: 2, type: 'ChangeVisuInputAction' },
      { event: 'OnMouseClick', index: 2, type: 'ChangeVisuInputAction' },
      { event: 'OnMouseUp', index: 0, type: 'STSnippetInputAction' },
    ] }) as { error: string };
    expect(r.error).toMatch(/removeActions\[0\].*type 'ChangeVisuInputAction' does not match .*'STSnippetInputAction' \(iB := iB \+ 1;\)/);
    expect(r.error).toMatch(/removeActions\[1\].*index out of range \(OnMouseClick has 3 action\(s\): 0\.\.2\)/);
    expect(r.error).toMatch(/removeActions\[3\].*listed twice/);
    expect(r.error).toMatch(/removeActions\[4\].*has no OnMouseUp actions/);
    expect(r.error).not.toMatch(/removeActions\[2\]/);
  });

  it('warns when the removed type cannot be created again by addActions', () => {
    const c = py('vu_remove_changes(a)', [
      ['OnMouseDown', 0, 'OpenDialogInputAction', 'DLG'],
      ['OnMouseClick', 1, 'STSnippetInputAction', 'iC := iC + 1;'],
    ]) as Array<[string, string, null, string | null, boolean]>;
    expect(c[0][0]).toBe('action.OnMouseDown[0]');
    expect(c[0][3]).toMatch(/cannot be created by addActions; only the backup/);
    expect(c[1]).toEqual(['action.OnMouseClick[1]', 'STSnippetInputAction: iC := iC + 1;', null, null, true]);
  });
});
