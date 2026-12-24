import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { describe, it, expect } from 'vitest';
import {
  encodeOnlinePayload, forcedFromOutput, formatOnlineResult, releasePayload, scriptErrorReason, valueItems,
} from '../../src/online-values';

describe('valueItems (write_variable / force_variable arguments)', () => {
  it('accepts the single form and trims', () => {
    expect(valueItems({ variablePath: ' PLC_PRG.iCount ', value: ' 5 ' })).toEqual([{ path: 'PLC_PRG.iCount', value: '5' }]);
  });

  it('accepts values', () => {
    expect(valueItems({ values: [{ variablePath: 'GVL.a', value: 'TRUE' }, { variablePath: 'GVL.b[1]', value: 'INT#-3' }] }))
      .toEqual([{ path: 'GVL.a', value: 'TRUE' }, { path: 'GVL.b[1]', value: 'INT#-3' }]);
  });

  it('refuses both forms, a half single form and no input', () => {
    expect(() => valueItems({ variablePath: 'GVL.a', value: '1', values: [{ variablePath: 'GVL.b', value: '2' }] })).toThrow(/not both/);
    expect(() => valueItems({ variablePath: 'GVL.a' })).toThrow(/variablePath and value/);
    expect(() => valueItems({})).toThrow(/variablePath and value/);
    expect(() => valueItems({ values: [] })).toThrow(/No variables/);
  });

  it('refuses empty values and the unforce markers (they would clear or release)', () => {
    expect(() => valueItems({ variablePath: 'GVL.a', value: '  ' })).toThrow(/Empty value/);
    expect(() => valueItems({ variablePath: 'GVL.a', value: '<Unforce>' })).toThrow(/release_force/);
    expect(() => valueItems({ variablePath: 'GVL.a', value: '<unforce and restore>' })).toThrow(/release_force/);
  });

  it('refuses duplicates (case-insensitive), the Application prefix and line breaks', () => {
    expect(() => valueItems({ values: [{ variablePath: 'GVL.a', value: '1' }, { variablePath: 'gvl.A', value: '2' }] })).toThrow(/twice/);
    expect(() => valueItems({ variablePath: 'Application.GVL.a', value: '1' })).toThrow(/Application/);
    expect(() => valueItems({ variablePath: 'GVL.a\nGVL.b', value: '1' })).toThrow(/line break/);
  });

  it('refuses more than 50 variables', () => {
    const values = Array.from({ length: 51 }, (_, i) => ({ variablePath: `GVL.a${i}`, value: '1' }));
    expect(() => valueItems({ values })).toThrow(/At most 50/);
  });
});

describe('releasePayload', () => {
  it('takes paths or all, not both or neither', () => {
    expect(releasePayload({ variablePaths: ['GVL.a'] })).toEqual({ action: 'release', paths: ['GVL.a'], all: false, restore: false });
    expect(releasePayload({ all: true, restore: true })).toEqual({ action: 'release', paths: [], all: true, restore: true });
    expect(() => releasePayload({})).toThrow(/either/);
    expect(() => releasePayload({ all: true, variablePaths: ['GVL.a'] })).toThrow(/either/);
    expect(() => releasePayload({ variablePaths: ['GVL.a', 'gvl.a'] })).toThrow(/twice/);
  });
});

describe('encodeOnlinePayload', () => {
  it('is base64 of utf-8 JSON, so quotes and non-ASCII never reach the script text', () => {
    const p = { action: 'write' as const, items: [{ path: 'GVL.s', value: "'Ä\"ő'\\" }] };
    expect(JSON.parse(Buffer.from(encodeOnlinePayload(p), 'base64').toString('utf8'))).toEqual(p);
    expect(encodeOnlinePayload(p)).toMatch(/^[A-Za-z0-9+/=]+$/);
  });
});

describe('formatOnlineResult', () => {
  it('shows old, requested and read value; a write difference is a note', () => {
    const r = formatOnlineResult({
      action: 'write', items: [{ path: 'PLC_PRG.iCount', old: 'DINT#505', requested: '1000', readBack: 'DINT#1026', matches: false }],
      notes: ['PLC_PRG.iCount reads back DINT#1026 (the program may have written it since)'], warnings: [], errors: [], forcedAfter: [],
    });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('Written: 1 variable(s).');
    expect(r.text).toContain('PLC_PRG.iCount: DINT#505 -> 1000, reads DINT#1026 (differs)');
    expect(r.text).toContain('Note: PLC_PRG.iCount');
    expect(r.text).toContain('Forced variables now: 0');
  });

  it('a force with errors is an error and lists the forced variables', () => {
    const r = formatOnlineResult({
      action: 'force', items: [{ path: 'GVL.a', old: 'INT#1', requested: '5', readBack: 'INT#1', matches: false }],
      errors: ['GVL.a reads back INT#1, not the forced value 5'], forcedAfter: ['GVL.a', 'GVL.b'],
    });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^ERROR: Forced: 1 variable\(s\)\./);
    expect(r.text).toContain('(DIFFERS)');
    expect(r.text).toContain('Forced variables now: 2 (GVL.a, GVL.b)');
  });

  it('release shows restore and warnings', () => {
    const r = formatOnlineResult({
      action: 'release', restore: true, items: [{ path: 'GVL.a', old: 'INT#8', readBack: 'INT#11' }],
      warnings: ['Forced meanwhile outside this call: GVL.c'], errors: [], forcedAfter: ['GVL.c'],
    });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('Released (restore): 1 variable(s).');
    expect(r.text).toContain('GVL.a: INT#8, reads INT#11');
    expect(r.text).toContain('WARNING: Forced meanwhile');
  });

  it('list shows forced and prepared values', () => {
    const r = formatOnlineResult({
      action: 'list', application: 'Application',
      forced: [{ path: 'GVL.a', value: 'INT#5', error: null }, { path: 'GVL.b', value: null, error: 'Not logged in' }],
      prepared: [{ path: 'GVL.c', value: 'INT#77' }],
    });
    expect(r.text).toContain('Forced variables: 2 (application Application)');
    expect(r.text).toContain('GVL.b = ? (Not logged in)');
    expect(r.text).toContain('GVL.c := INT#77');
    expect(formatOnlineResult({ action: 'list', forced: [], prepared: [] }).text).toBe('Forced variables: 0');
  });
});

describe('output lines', () => {
  it('forcedFromOutput reads ov_print_forced lines; paths may contain commas', () => {
    const out = 'DEBUG: x\nForced variables: 2 (GVL.a[1, 2]; PLC_PRG.x)\nForces removed by the download: 0\n';
    expect(forcedFromOutput(out, 'Forced variables')).toEqual(['GVL.a[1, 2]', 'PLC_PRG.x']);
    expect(forcedFromOutput(out, 'Forces removed by the download')).toEqual([]);
    expect(forcedFromOutput(out, 'Forced variables left on the PLC')).toBeNull();
  });

  it('scriptErrorReason takes the SCRIPT_ERROR line', () => {
    expect(scriptErrorReason('DEBUG\nSCRIPT_ERROR: Refused: forced: GVL.a\n')).toBe('Refused: forced: GVL.a');
    expect(scriptErrorReason('no marker')).toBeNull();
  });
});

// Plain-Python helpers under a local CPython; skipped when none is installed.
const python = ['python', 'python3'].find((p) => spawnSync(p, ['--version']).status === 0);

function pyFunctions(file: string, names: string[]): string {
  const src = fs.readFileSync(path.join(__dirname, '../../src/scripts', file), 'utf8');
  return names.map((n) => {
    const start = src.indexOf(`def ${n}(`);
    const end = src.indexOf('\ndef ', start + 1);
    return src.slice(start, end === -1 ? undefined : end);
  }).join('\n');
}

function runPy(code: string, input: unknown): unknown {
  const r = spawnSync(python!, ['-I', '-c', code], { input: JSON.stringify(input), encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

describe.skipIf(!python)('choose_scan_node (connect_to_device node choice)', () => {
  const src = pyFunctions('ensure_online_connection.py', ['choose_scan_node']);
  const choose = (nodes: Array<[string, string]>, hint: string, node: string) => runPy(`${src}
import json, sys
a = json.loads(sys.stdin.read())
try:
    print(json.dumps(choose_scan_node([tuple(n) for n in a["n"]], a["h"], a["a"])))
except ValueError as e:
    print(json.dumps(str(e)))
`, { n: nodes, h: hint, a: node });

  const two: Array<[string, string]> = [['PLC_A', '0301.B0F7'], ['PLC_B', '0301.C001']];

  it('takes a single node', () => {
    expect(choose([['X', '0301.B0F7']], '', '')).toBe(0);
  });

  it('several nodes without a clear match are refused with the list', () => {
    const msg = choose(two, 'something else', '') as string;
    expect(msg).toMatch(/found 2 nodes/);
    expect(msg).toContain("'PLC_A' (0301.B0F7), 'PLC_B' (0301.C001)");
    expect(msg).toContain('nodeAddress');
    expect(choose([['PLC', 'a'], ['PLC', 'b']], 'plc type', '')).toMatch(/found 2 nodes/);
  });

  it('a single name match is clear', () => {
    expect(choose(two, 'device plc_b v3', '')).toBe(1);
  });

  it('nodeAddress picks its node (case-insensitive) or is refused with the list', () => {
    expect(choose(two, '', '0301.c001')).toBe(1);
    expect(choose([['X', '0301.B0F7']], '', '0301.B0F7')).toBe(0);
    expect(choose(two, '', '0301.FFFF')).toMatch(/'0301.FFFF' is not among the 2 node\(s\)/);
  });
});

describe.skipIf(!python)('_online_values plain helpers', () => {
  const src = `unicode = str\ndef _to_unicode(s):\n    return u'' if s is None else str(s)\n` +
    pyFunctions('_online_values.py', ['ov_key', 'ov_match', 'ov_find', 'ov_strip_type', 'ov_same', 'ov_items']) +
    `\nOV_MAX_ITEMS = 50\nOV_SPECIAL_VALUES = (u'<unforce>', u'<unforce and restore>')\n`;
  const call = (expr: string, input: unknown) => runPy(`${src}
import json, sys
a = json.loads(sys.stdin.read())
try:
    print(json.dumps(${expr}))
except ValueError as e:
    print(json.dumps("ValueError: " + str(e)))
`, input);

  it('ov_same ignores the type prefix, case and float noise', () => {
    const same = (r: string, v: string) => call('ov_same(a[0], a[1])', [r, v]);
    expect(same('1000', 'DINT#1000')).toBe(true);
    expect(same('INT#-3', 'INT#-3')).toBe(true);
    expect(same('true', 'TRUE')).toBe(true);
    expect(same('3.14', 'REAL#3.1400001')).toBe(true);
    expect(same('T#5s', 'TIME#5S')).toBe(true);
    expect(same('1000', 'DINT#1026')).toBe(false);
    expect(same("'a#b'", "'a#b'")).toBe(true);
    expect(same("'x'", "'y'")).toBe(false);
  });

  it('ov_match: an entry listed without scope (forced in a POU editor) matches every path ending in it', () => {
    const match = (e: string, p: string) => call('ov_match(a[0], a[1])', [e, p]);
    expect(match('PLC_PRG.aArr[1]', 'plc_prg.aarr[1]')).toBe(true);
    expect(match('iD', 'PLC_PRG.iD')).toBe(true);
    expect(match('iD', 'GVL.st.iD')).toBe(true);
    expect(match('iD', 'PLC_PRG.iDx')).toBe(false);
    expect(match('PLC_PRG.iD', 'FB.iD')).toBe(false);
    expect(match('PLC_PRG.iD', 'iD')).toBe(false);
    expect(call('ov_find(a[0], a[1])', [['iD', 'GVL.x'], 'PLC_PRG.iD'])).toEqual(['iD']);
  });

  it('ov_items checks the payload again', () => {
    expect(call('ov_items(a)', { items: [{ path: ' GVL.a ', value: ' 1 ' }] })).toEqual([['GVL.a', '1']]);
    expect(call('ov_items(a)', { items: [{ path: 'GVL.a', value: '' }] })).toMatch(/Empty value/);
    expect(call('ov_items(a)', { items: [{ path: 'GVL.a', value: '<UNFORCE>' }] })).toMatch(/release_force/);
    expect(call('ov_items(a)', { items: [{ path: 'GVL.a', value: '1' }, { path: 'gvl.a', value: '2' }] })).toMatch(/twice/);
    expect(call('ov_items(a)', { items: [] })).toMatch(/No variables/);
  });
});
