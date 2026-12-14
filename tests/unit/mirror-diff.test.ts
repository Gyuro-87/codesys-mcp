import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { diffLines, unifiedHunks } from '../../src/mirror/line-diff';
import { RawMirror, buildSnapshot } from '../../src/mirror/format';
import { loadSnapshot } from '../../src/mirror/writer';
import { MirrorDiff, diffJson, diffSnapshots, formatDiff } from '../../src/mirror/diff';
import { button, find, rawProject } from '../fixtures/mirror/raw-project';

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'mirror', 'Demo.src');
const APP = 'Device/Plc Logic/Application';
const snap = (raw: RawMirror) => buildSnapshot(raw, { tool: 't', codesysVersion: 'c', includeNonText: true });

describe('line diff', () => {
  it('handles empty, identical, inserted and deleted text', () => {
    expect(unifiedHunks('', '')).toEqual([]);
    expect(unifiedHunks('a\nb\n', 'a\nb\n')).toEqual([]);
    expect(unifiedHunks('', 'a\n')).toEqual(['@@ -0,0 +1,1 @@', '+a']);
    expect(unifiedHunks('a\nb\nc\n', 'a\nc\n')).toEqual(['@@ -1,3 +1,2 @@', ' a', '-b', ' c']);
    expect(unifiedHunks('a\nc\n', 'a\nb\nc\n')).toEqual(['@@ -1,2 +1,3 @@', ' a', '+b', ' c']);
  });

  it('treats CRLF like LF', () => {
    expect(unifiedHunks('a\r\nb\r\n', 'a\nb\n')).toEqual([]);
    expect(unifiedHunks('a\r\nb', 'a\nB')).toEqual(['@@ -1,2 +1,2 @@', ' a', '-b', '+B']);
  });

  it('emits several hunks with correct line numbers and joins close ones', () => {
    const a = Array.from({ length: 30 }, (_, i) => `l${i + 1}`);
    const b = [...a];
    b[2] = 'X';
    b.splice(20, 0, 'NEW');
    expect(unifiedHunks(a.join('\n'), b.join('\n'), { context: 1 })).toEqual([
      '@@ -2,3 +2,3 @@', ' l2', '-l3', '+X', ' l4', '@@ -20,2 +20,3 @@', ' l20', '+NEW', ' l21',
    ]);
    b[4] = 'Y';
    expect(unifiedHunks(a.join('\n'), b.join('\n')).filter((l) => l.startsWith('@@'))).toHaveLength(2);
  });

  it('cuts long output and says so', () => {
    expect(unifiedHunks('', 'a\nb\nc\nd\n', { maxLines: 3 }))
      .toEqual(['@@ -0,0 +1,4 @@', '+a', '+b', '... diff truncated (2 more line(s))']);
  });

  it('is a valid and minimal edit script for random texts', () => {
    let seed = 7;
    const rnd = (n: number): number => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    for (let r = 0; r < 300; r++) {
      const a = Array.from({ length: rnd(12) }, () => 'abc'[rnd(3)]);
      const b = Array.from({ length: rnd(12) }, () => 'abc'[rnd(3)]);
      const ops = diffLines(a.join('\n'), b.join('\n'));
      expect(ops.filter((o) => o.t !== '+').map((o) => o.s)).toEqual(a);
      expect(ops.filter((o) => o.t !== '-').map((o) => o.s)).toEqual(b);
      const L = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
      for (let x = a.length - 1; x >= 0; x--) {
        for (let y = b.length - 1; y >= 0; y--) L[x][y] = a[x] === b[y] ? L[x + 1][y + 1] + 1 : Math.max(L[x + 1][y], L[x][y + 1]);
      }
      expect(ops.filter((o) => o.t === ' ')).toHaveLength(L[0][0]);
    }
  });

  it('falls back to a full replacement for huge differences', () => {
    const lines = (p: string): string => Array.from({ length: 3000 }, (_, i) => `${p}${i}`).join('\n');
    expect(diffLines(lines('a'), lines('b'))).toHaveLength(6000);
  });
});

describe('mirror diff', () => {
  const changed = (edit: (raw: RawMirror) => void): MirrorDiff => {
    const raw = rawProject();
    edit(raw);
    return diffSnapshots(loadSnapshot(FIXTURE), snap(raw));
  };

  it('reports nothing for the same state', () => {
    expect(changed(() => undefined).objects).toEqual([]);
  });

  it('reports text, key-level JSON, added and removed objects', () => {
    const d = changed((raw) => {
      find(raw, 'PLC_PRG').implementation = 'fbPump(bStart := TRUE);';
      find(raw, 'VIS_Main').visualization!.elements = [{ ...button('New', 'u9', 0), name: 'btnNew' }, button('Run', 'u2', 1)] as never;
      find(raw, 'TL_Status').textlist!.rows.push({ id: '1', text: 'Ein', translations: {} });
      raw.objects = raw.objects.filter((o) => !['GVL', 'Recipe Manager'].includes(o.segments[3]));
      raw.objects.push({ ...find(raw, 'ST_Recipe'), segments: [...APP.split('/'), 'ST_New'], guid: 'new' });
    });
    const by = Object.fromEntries(d.objects.map((o) => [o.path.split('/').pop(), o]));
    expect(by.PLC_PRG).toMatchObject({ status: 'changed', kind: 'program' });
    expect(by.PLC_PRG.diffs[0].lines.slice(-2)).toEqual(['-fbPump(bStart := GVL.bEnable);', '+fbPump(bStart := TRUE);']);
    expect(by.VIS_Main.diffs[0].lines[0]).toBe('elements[btnStart].properties.Texts.Text: "Start" -> "Run"');
    expect(by.VIS_Main.diffs[0].lines[1]).toMatch(/^elements\[btnNew\]: added /);
    expect(by.VIS_Main.diffs[0].lines).toHaveLength(2); // the shifted index is no change
    expect(by.TL_Status.diffs[0].lines).toEqual(['rows[1]: added {"id":"1","text":"Ein","translations":{}}']);
    expect(by.ST_New.status).toBe('added');
    expect(by.GVL.status).toBe('removed');
    expect(by['Recipe Manager']).toMatchObject({ status: 'removed', kind: 'unsupported' });
    expect(d.objects).toHaveLength(6);
  });

  it('detects a rename by GUID and does not list the unchanged members', () => {
    const d = changed((raw) => {
      for (const o of raw.objects) if (o.segments[3] === 'FB_Pump') o.segments[3] = 'FB_Motor';
      const fb = find(raw, 'FB_Motor');
      fb.declaration = fb.declaration!.replace('FB_Pump', 'FB_Motor');
    });
    expect(d.objects).toHaveLength(1);
    expect(d.objects[0]).toMatchObject({ status: 'renamed', path: `${APP}/FB_Motor`, oldPath: `${APP}/FB_Pump` });
    expect(d.objects[0].diffs[0].lines).toContain('+FUNCTION_BLOCK FB_Motor');
  });

  it('pairs a re-created object by its path', () => {
    expect(changed((raw) => { find(raw, 'GVL').guid = 'other'; }).objects).toEqual([]);
  });

  it('limits by scope', () => {
    const raw = rawProject();
    find(raw, 'PLC_PRG').implementation = 'x;';
    find(raw, 'F_Scale').implementation = 'x;';
    const d = diffSnapshots(loadSnapshot(FIXTURE), snap(raw), 'Application/Utils');
    expect(d.objects.map((o) => o.path)).toEqual([`${APP}/Utils/F_Scale`]);
  });

  it('diffs JSON lists by key, by index and in order', () => {
    expect(diffJson({ a: [{ name: 'x', v: 1 }, { name: 'y', v: 1 }] }, { a: [{ name: 'y', v: 1 }, { name: 'x', v: 2 }] }))
      .toEqual(['a[x].v: 1 -> 2', 'a: order changed: y, x']);
    expect(diffJson(['p', 'q'], ['p', 'r', 's'])).toEqual(['[1]: "q" -> "r"', '[2]: added "s"']);
    expect(diffJson({ i: 'a\nb' }, { i: 'a\nc' })).toEqual(['i:', '  @@ -1,2 +1,2 @@', '   a', '  -b', '  +c']);
  });

  it('formats a summary and applies the limits', () => {
    const opts = { baseLabel: 'A', otherLabel: 'B', maxLinesPerFile: 4, maxLinesTotal: 6 };
    const text = formatDiff(changed((raw) => {
      find(raw, 'PLC_PRG').implementation = 'a;\nb;\nc;\nd;';
      find(raw, 'GVL').declaration = 'VAR_GLOBAL\nEND_VAR';
      find(raw, 'F_Scale').implementation = 'x;';
    }), opts);
    expect(text).toContain('0 added, 0 removed, 3 changed, 0 renamed, 17 unchanged.');
    expect(text).toMatch(/diff truncated \(\d+ more line/);
    expect(text).toContain('Total diff limit reached; not shown:');
    expect(formatDiff(changed(() => undefined), opts)).toContain('No differences.');
  });
});
