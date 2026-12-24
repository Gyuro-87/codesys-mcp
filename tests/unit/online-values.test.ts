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

describe('control characters in paths and values (0.22.0)', () => {
  it('refuses line breaks, tab, NUL and DEL in a path or a value before anything runs', () => {
    expect(() => valueItems({ variablePath: 'GVL.a\rx', value: '1' })).toThrow(/line break/);
    expect(() => valueItems({ variablePath: 'GVL.a\tb', value: '1' })).toThrow(/control character \(0x09\)/);
    expect(() => valueItems({ values: [{ variablePath: 'GVL.a', value: '1' }, { variablePath: 'GVL.b', value: "'x\ny'" }] }))
      .toThrow(/value for 'GVL.b' contains a line break/);
    expect(() => valueItems({ variablePath: 'GVL.a', value: '1\u0000' })).toThrow(/0x00/);
    expect(() => valueItems({ variablePath: 'GVL.a', value: "'a\u007fb'" })).toThrow(/0x7f/);
    expect(() => releasePayload({ variablePaths: ['GVL.a\u001b'] })).toThrow(/0x1b/);
    expect(valueItems({ variablePath: ' GVL.a ', value: " 'a b' " })).toEqual([{ path: 'GVL.a', value: "'a b'" }]);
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

describe.skipIf(!python)('choose_scan_node (connect_to_device node choice, P7 / G4)', () => {
  const src = pyFunctions('ensure_online_connection.py', ['same_device_kind', '_last_byte_matches', 'choose_scan_node']);
  type N = { name: string; type: string; address: string; ident: [number, string] | null };
  const choose = (nodes: N[], node: string, ip: string, proj: [number, string] | null) => runPy(`${src}
import json, sys
a = json.loads(sys.stdin.read())
nodes = [dict(n, ident=tuple(n["ident"]) if n["ident"] else None) for n in a["n"]]
try:
    print(json.dumps(choose_scan_node(nodes, a["a"], a["ip"], tuple(a["p"]) if a["p"] else None)))
except ValueError as e:
    print(json.dumps(str(e)))
`, { n: nodes, a: node, ip, p: proj });

  const win: N = { name: 'HOST-1', type: 'CODESYS Control Win V3 x64', address: '0001', ident: [4096, '4'] };
  const pi: N = { name: 'raspberrypi', type: 'CODESYS Control for Raspberry Pi SL', address: '0301.1032', ident: [4102, '16'] };
  const winProject: [number, string] = [4096, '0000 0004'];
  const piProject: [number, string] = [4102, '0000 0010'];

  it('never picks a node from ipAddress alone, also not a single one', () => {
    expect(choose([win], '', '127.0.0.1', winProject)).toMatch(/does not contain the IP[\s\S]*found 1 node\(s\)[\s\S]*nodeAddress/);
    const msg = choose([win, pi], '', '192.0.2.50', winProject) as string;
    expect(msg).toContain("'raspberrypi' CODESYS Control for Raspberry Pi SL (0301.1032) [last byte matches 192.0.2.50]");
    expect(msg).toContain("'HOST-1' CODESYS Control Win V3 x64 (0001),");
  });

  it('nodeAddress picks its node, case-insensitive; an unknown one is refused with the list (S11)', () => {
    expect(choose([win, pi], '0001', '127.0.0.1', winProject)).toBe(0);
    expect(choose([win, pi], '0301.1032', '', piProject)).toBe(1);
    expect(choose([win, pi], '0301.FFFF', '10.0.0.9', winProject)).toMatch(/'0301.FFFF' is not among the 2 node\(s\)/);
  });

  it('the node must be of the project device kind (scan id decimal, descriptor id hex)', () => {
    expect(choose([win, pi], '0301.1032', '', winProject)).toMatch(/is a 'CODESYS Control for Raspberry Pi SL', not the device of the project[\s\S]*Not connected/);
    expect(choose([win, pi], '0001', '', piProject)).toMatch(/not the device of the project/);
    expect(choose([{ ...win, ident: null }], '0001', '', winProject)).toBe(0);
    expect(choose([win], '0001', '', null)).toBe(0);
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
