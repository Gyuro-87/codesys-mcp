/**
 * 0.24.0: read_variable expands arrays, ranges and structures through the
 * compiler model (_var_resolve.py, dev/SPEC_RELIABILITY.md step 2, V1-V3,
 * T1-T4). The helper runs here under CPython against a fake compile context
 * shaped like the SP20 P5 one (probe V2).
 */
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { describe, it, expect } from 'vitest';
import { formatReadVariable } from '../../src/read-variable-format';

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'scripts', '_var_resolve.py'), 'utf8');
const python = ['python', 'python3'].find((p) => spawnSync(p, ['--version']).status === 0);

const FAKES = `
unicode = str
def _to_unicode(s): return str(s)
class Dim(object):
    def __init__(self, lo, hi): self.lo = lo; self.hi = hi
    def LowerBorderInt(self, scope): return (self.lo, True)
    def UpperBorderInt(self, scope): return (self.hi, True)
class T(object):
    def __init__(self, cls, name, dims=None, base=None):
        self.Class = cls; self.Name = name; self.Base = base
        self.Dimensions = [Dim(a, b) for a, b in (dims or [])]
    def __str__(self): return self.Name
INT = T('Int', 'INT'); REAL = T('Real', 'REAL'); S20 = T('String', 'STRING(20)')
def arr(dims, base): return T('Array', 'ARRAY', dims, base)
class V(object):
    def __init__(self, n, t, flags='Local, IsCompiled'): self.OrgName = n; self.Name = n.upper(); self.CompiledType = t; self.Flags = flags
class Sig(object):
    def __init__(self, pt, vs): self.POUType = pt; self.AllVariables = vs
    def __getitem__(self, n):
        for v in self.AllVariables:
            if v.Name == n.upper(): return v
        return None
ITEM = T('Userdef', 'ST_Item'); TON = T('Userdef', 'TON'); COLOR = T('Userdef', 'E_Color')
SIGS = {
  'GVL': Sig('VarGlobal', [V('aInt', arr([(0, 9)], INT)), V('aNeg', arr([(-3, 3)], INT)),
      V('a2D', arr([(1, 2), (0, 2)], INT)), V('aOfA', arr([(1, 2)], arr([(1, 3)], INT))),
      V('aStruct', arr([(1, 3)], ITEM)), V('aBig', arr([(1, 300)], INT)), V('iPlain', INT),
      V('stOne', ITEM), V('fbT', TON), V('eCol', COLOR)]),
  'ST_ITEM': Sig('Type', [V('iId', INT), V('rValue', REAL), V('sName', S20)]),
  'E_COLOR': Sig('Type', [V('Red', COLOR), V('Green', COLOR)]),
  'PRG': Sig('Program', [V('xRun', T('Bool', 'BOOL')), V('stIt', ITEM), V('tTmp', INT, 'Local, Temp, IsCompiled'),
      V('cMax', INT, 'Local, Constant, IsCompiled'), V('fbTimer', TON), V('iIn', INT, 'Input, IsCompiled')]),
  'PLIST': Sig('VarGlobal', [V('__dwChecksum', INT, 'Retain, Persistent, Global'), V('diP', INT, 'Retain, Persistent, Global')]),
  'NOVARS': Sig('Program', [V('tOnly', INT, 'Local, Temp')]),
}
class Cc(object):
    def GetSignature(self, n): return SIGS.get(n.upper())
cc = Cc(); scope = object()
import json
def plan(p):
    res = vr_resolve(cc, scope, p)
    if res is None: return 'UNRESOLVED'
    pl = vr_plan(cc, scope, res)
    if pl is None: return 'ELEMENTARY ' + vr_typename(res['type'], scope)
    return json.dumps({'header': pl['header'], 'total': pl['total'], 'leaves': pl['leaves']})
def err(p):
    try:
        plan(p); return 'NO ERROR'
    except ValueError as e:
        return 'ERR ' + str(e)
`;

function py(body: string): string {
  const r = spawnSync(python!, ['-I', '-c', `${FAKES}\n${SRC}\n${body}`], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}
const plan = (p: string) => {
  const out = py(`print(plan(${JSON.stringify(p)}))`);
  return out.startsWith('{') ? JSON.parse(out) : out;
};
const err = (p: string) => py(`print(err(${JSON.stringify(p)}))`);

describe.skipIf(!python)('_var_resolve (0.24.0, T1-T4)', () => {
  it('T1: a range of a one-dimensional array, with the element type', () => {
    const p = plan('GVL.aInt[3..7]');
    expect(p.header).toBe('GVL.aInt[3..7]: 5 value(s) of ARRAY [0..9] OF INT');
    expect(p.leaves).toEqual([3, 4, 5, 6, 7].map((i) => [`GVL.aInt[${i}]`, 'INT']));
  });

  it('T1: a whole array with a negative lower bound, two dimensions, array of arrays', () => {
    expect(plan('GVL.aNeg').leaves.map((l: string[]) => l[0])).toEqual([-3, -2, -1, 0, 1, 2, 3].map((i) => `GVL.aNeg[${i}]`));
    expect(plan('GVL.a2D').leaves.map((l: string[]) => l[0])).toEqual(['GVL.a2D[1,0]', 'GVL.a2D[1,1]', 'GVL.a2D[1,2]', 'GVL.a2D[2,0]', 'GVL.a2D[2,1]', 'GVL.a2D[2,2]']);
    expect(plan('GVL.a2D[1..2, 1]').leaves.map((l: string[]) => l[0])).toEqual(['GVL.a2D[1,1]', 'GVL.a2D[2,1]']);
    const a = plan('GVL.aOfA');
    expect(a.header).toBe('GVL.aOfA: 6 value(s) of ARRAY [1..2] OF ARRAY [1..3] OF INT');
    expect(a.leaves[4]).toEqual(['GVL.aOfA[2][2]', 'INT']);
  });

  it('structures are expanded into members, also inside arrays; case of the path does not matter', () => {
    expect(plan('GVL.stOne').leaves).toEqual([['GVL.stOne.iId', 'INT'], ['GVL.stOne.rValue', 'REAL'], ['GVL.stOne.sName', 'STRING(20)']]);
    const p = plan('gvl.aStruct[2..3]');
    expect(p.total).toBe(6);
    expect(p.leaves[0]).toEqual(['gvl.aStruct[2].iId', 'INT']);
  });

  it('T2: more than 200 values: the first 200 and the true total', () => {
    const p = plan('GVL.aBig');
    expect(p.leaves.length).toBe(200);
    expect(p.total).toBe(300);
    expect(p.leaves[199][0]).toBe('GVL.aBig[200]');
  });

  it('T3: outside the bounds or reversed: an error with the real bounds', () => {
    expect(err('GVL.aInt[3..12]')).toBe("ERR 'GVL.aInt' has the bounds [0..9]; 3..12 is outside them. Nothing was read.");
    expect(err('GVL.aNeg[-4..0]')).toContain('[-3..3]');
    expect(err('GVL.aInt[7..3]')).toContain('is reversed; write the lower index first. Bounds: [0..9]');
    expect(err('GVL.a2D[1..3, 0]')).toContain('[1..2, 0..2]');
    expect(err('GVL.aStruct[4].iId')).toContain("'GVL.aStruct' has the bounds [1..3]; 4 is outside them");
    expect(err('GVL.a2D[1]')).toContain('has 2 dimension(s)');
    expect(err('GVL.aInt[1..2].x')).toContain('allowed only in the last index');
    expect(err('GVL.aStruct[1..2].iId')).toContain('allowed only in the last index');
    expect(err('GVL.stOne.iNope')).toContain('Members: iId, rValue, sName');
  });

  it('T4: plain values stay on the old path (with their type); unknown paths too', () => {
    expect(plan('GVL.iPlain')).toBe('ELEMENTARY INT');
    expect(plan('GVL.aInt[3]')).toBe('ELEMENTARY INT');
    expect(plan('GVL.stOne.sName')).toBe('ELEMENTARY STRING(20)');
    expect(plan('GVL.eCol')).toBe('ELEMENTARY E_Color'); // enumeration: not expanded
    expect(plan('GVL.nope')).toBe('UNRESOLVED');
    expect(plan('OtherPrg.x')).toBe('UNRESOLVED');
    expect(err('GVL.nope[1..2]')).toContain('bounds are unknown');
  });

  it('a library function block cannot be expanded: says to read its members', () => {
    expect(err('GVL.fbT')).toContain('library type); read its members by name');
    expect(plan('GVL.fbT.Q')).toBe('UNRESOLVED');
  });
});

describe.skipIf(!python)('_var_resolve: a whole program or GVL by its name', () => {
  it('a program: readable variables expanded, the rest named', () => {
    const r = plan('PRG');
    expect(r.leaves.map((l: string[]) => l[0])).toEqual(['PRG.xRun', 'PRG.stIt.iId', 'PRG.stIt.rValue', 'PRG.stIt.sName', 'PRG.iIn']);
    expect(r.total).toBe(5);
    expect(r.header).toBe('PRG: 5 value(s) of PROGRAM PRG; not read: tTmp (VAR_TEMP), cMax (constant), fbTimer (type TON: read its members by name)');
  });

  it('a GVL: limit 200 with the true total; a persistent list without its implicit header', () => {
    const g = plan('GVL');
    expect(g.leaves).toHaveLength(200);
    expect(g.total).toBe(10 + 7 + 6 + 6 + 9 + 300 + 1 + 3 + 1);
    expect(g.header).toContain('not read: fbT (type TON');
    expect(plan('PLIST')).toEqual({ header: 'PLIST: 1 value(s) of VAR_GLOBAL list PLIST', total: 1, leaves: [['PLIST.diP', 'INT']] });
  });

  it('nothing readable, an unknown or unused name, a type name: an error, nothing read', () => {
    expect(plan('NOVARS')).toEqual({ header: 'NOVARS: 0 value(s) of PROGRAM NOVARS; not read: tOnly (VAR_TEMP)', total: 0, leaves: [] });
    expect(err('Nope')).toContain("'Nope' is not a program or global variable list of the compiled application");
    expect(err('ST_Item')).toContain("'ST_Item' is a Type, not a program or global variable list");
  });
});

describe('formatReadVariable', () => {
  it('a plain value: the 0.23.0 line', () => {
    expect(formatReadVariable({ variable: 'GVL.i', value: 'INT#4', type: 'INT', raw: null, application: 'Application' })).toBe('GVL.i = INT#4 (INT)');
    expect(formatReadVariable({ variable: 'GVL.i', value: 'INT#4', type: null, raw: null, application: 'A' })).toBe('GVL.i = INT#4 (unknown)');
  });

  it('elements: header, one line each, the rest counted', () => {
    const t = formatReadVariable({
      variable: 'GVL.aBig', value: null, type: null, raw: null, application: 'A',
      header: 'GVL.aBig: 300 value(s) of ARRAY [1..300] OF INT',
      elements: [{ path: 'GVL.aBig[1]', type: 'INT', value: 'INT#0' }], total: 300,
    });
    expect(t.split('\n')).toEqual([
      'GVL.aBig: 300 value(s) of ARRAY [1..300] OF INT',
      'GVL.aBig[1] = INT#0 (INT)',
      "299 more value(s) not shown (300 in total, the limit is 1). Read the rest with a range, e.g. 'GVL.aBig[a..b]'.",
    ]);
  });

  it('a whole program or GVL: the rest is read by variable path, not by a range', () => {
    const t = formatReadVariable({
      variable: 'GVL', value: null, type: null, raw: null, application: 'A', header: 'GVL: 2 value(s) of VAR_GLOBAL list GVL',
      elements: [{ path: 'GVL.a', type: 'INT', value: 'INT#0' }], total: 2,
    });
    expect(t).toContain("Read the rest by variable path, e.g. 'GVL.<name>' (arrays with a range).");
  });
});
