import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  MirrorSnapshot, RawMirror, buildSnapshot, extractBody, refineKind, resolveScope, sanitizeSegment, scopeMatcher, stableJson,
} from '../../src/mirror/format';
import { loadSnapshot, readManifest, writeSnapshot } from '../../src/mirror/writer';
import { diffSnapshots } from '../../src/mirror/diff';
import { COLLECT_HELPERS, collectParams, formatExport, fromCollected } from '../../src/mirror';
import { ScriptManager } from '../../src/script-manager';
import { cfcXml, find, rawProject } from '../fixtures/mirror/raw-project';

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'mirror', 'Demo.src');
const APP = 'Device/Plc Logic/Application';
const OPTS = { tool: 'codesys-mcp-hc test', codesysVersion: 'CODESYS V3.5 SP20 Patch 5', includeNonText: true };
const snap = (raw: RawMirror = rawProject(), over: Partial<typeof OPTS> = {}): MirrorSnapshot => buildSnapshot(raw, { ...OPTS, ...over });
const order = (raw: RawMirror = rawProject()): string[] => raw.objects.map((o) => o.segments.join('/'));

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-test-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** All files below a folder with their contents. */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(root, full).replace(/\\/g, '/')] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(root);
  return out;
}

/** Mark the objects outside a scope like the collector does. */
function scoped(raw: RawMirror, scopePath: string): RawMirror {
  const match = scopeMatcher(scopePath);
  return {
    ...raw,
    scopePath,
    objects: raw.objects.map((o) => (match(o.segments.join('/'))
      ? o
      : { segments: o.segments, guid: o.guid, typeGuid: o.typeGuid, kind: o.kind, inScope: false })),
  };
}

describe('mirror format', () => {
  it('matches the fixture folder', () => {
    const s = snap();
    const fixture = loadSnapshot(FIXTURE);
    expect(Object.fromEntries(s.files)).toEqual(Object.fromEntries(fixture.files));
    expect(s.manifest).toEqual(fixture.manifest);
    expect(s.warnings).toEqual([]);
  });

  it('writes sections, LF and one trailing newline', () => {
    const f = snap().files;
    expect(f.get(`${APP}/PLC_PRG.st`)).toBe(
      '(*@mirror DECLARATION*)\nPROGRAM PLC_PRG\nVAR\n\tfbPump : FB_Pump;\nEND_VAR\n(*@mirror IMPLEMENTATION*)\nfbPump(bStart := GVL.bEnable);\n');
    expect(f.get(`${APP}/GVL.st`)).toBe(
      '(*@mirror DECLARATION*)\nVAR_GLOBAL\n\t// \u00e1rv\u00edzt\u0171r\u0151 t\u00fck\u00f6rf\u00far\u00f3g\u00e9p\n\tbEnable : BOOL;\nEND_VAR\n');
    expect(f.get(`${APP}/FB_Pump/A_Reset.st`)).toBe('(*@mirror IMPLEMENTATION*)\n');
    expect(f.has(`${APP}/FB_Pump/Speed.get.st`)).toBe(true);
    for (const text of f.values()) {
      expect(text).not.toContain('\r');
      expect(text).toMatch(/[^\n]\n$/);
    }
  });

  it('keeps only the own body of a graphical POU, independent of the export time', () => {
    const raw = rawProject();
    find(raw, 'CFC_Mixer').xml = cfcXml(10, '2027-07-07T07:07:07');
    expect(snap(raw)).toEqual(snap());
    const f = snap().files;
    expect(f.get(`${APP}/CFC_Mixer.st`)).toContain('(*@mirror IMPLEMENTATION external=CFC_Mixer.plcopen.xml*)');
    expect(f.get(`${APP}/CFC_Mixer.plcopen.xml`)).toMatch(/^ +<body>\n[\s\S]*<\/body>\n$/);
    expect(f.get(`${APP}/IL_Old.st`)).toContain('(*@mirror IMPLEMENTATION unsupported=IL*)');
  });

  it('finds the body of a method, accessor and action, not the owner POU body', () => {
    const xml = '<pou name="FB"><!-- <body> --><actions><action name="A"><body a="x>y"><LD/></body></action></actions><body><ST>own</ST></body>' +
      '<addData><Method name="M"><body><FBD/></body></Method><Property name="P"><SetAccessor><body><LD/></body></SetAccessor>' +
      '<GetAccessor><body/></GetAccessor></Property></addData></pou>';
    expect(extractBody(xml, 'action')).toBe('<body a="x>y"><LD/></body>\n');
    expect(extractBody(xml, 'pou')).toBe('<body><ST>own</ST></body>\n');
    expect(extractBody(xml, 'Method')).toBe('<body><FBD/></body>\n');
    expect(extractBody(xml, 'GetAccessor')).toBe('<body/>\n');
    expect(extractBody(xml, 'transition')).toBeNull();
  });

  it('refines POU and DUT kinds from the declaration', () => {
    expect(refineKind('pou', "{attribute 'x'}\n// PROGRAM\nFUNCTION_BLOCK FINAL FB_X")).toBe('functionBlock');
    expect(refineKind('pou', 'FUNCTION F : INT')).toBe('function');
    expect(refineKind('dut', 'TYPE ST_A EXTENDS ST_B :\nSTRUCT\nEND_STRUCT\nEND_TYPE')).toBe('struct');
    expect(refineKind('dut', "{attribute 'strict'}\nTYPE E_Mode :\n(\n\tIdle := 0\n);\nEND_TYPE")).toBe('enum');
    expect(refineKind('dut', 'TYPE U :\nUNION\nEND_UNION\nEND_TYPE')).toBe('union');
    expect(refineKind('dut', 'TYPE T_A : INT(0..10);\nEND_TYPE')).toBe('alias');
  });

  it('makes names safe for Windows and keeps the real name in the manifest', () => {
    expect(sanitizeSegment('a<b>c:d"e/f\\g|h?i*j')).toBe('a_b_c_d_e_f_g_h_i_j');
    expect(sanitizeSegment('con')).toBe('_con');
    expect(sanitizeSegment('name. ')).toBe('name__');
    expect(sanitizeSegment('..')).toBe('__');
    const raw = rawProject();
    find(raw, 'TL_Status').segments = ['TL/Status'];
    expect(snap(raw).manifest.objects.find((o) => o.guid.startsWith('00000018')))
      .toMatchObject({ path: 'TL/Status', files: [{ file: 'TL_Status.textlist.json' }] });
  });

  it('separates objects whose file names collide', () => {
    const raw = rawProject();
    find(raw, 'GVL').segments = ['A_B'];
    find(raw, 'ST_Recipe').segments = ['a?B'];
    const files = snap(raw).manifest.objects.filter((o) => ['A_B', 'a?B'].includes(o.path)).map((o) => o.files[0].file);
    expect(files).toEqual(['A_B.st', 'a_B~00000008.st']);
  });

  it('sorts JSON keys', () => {
    expect(stableJson({ b: [{ d: 1, c: null }], a: 'x' }))
      .toBe('{\n  "a": "x",\n  "b": [\n    {\n      "c": null,\n      "d": 1\n    }\n  ]\n}\n');
  });
});

describe('export report', () => {
  const extra = (kind: string, n: number, name: string, declaration?: string): RawMirror['objects'][number] => ({
    segments: [...APP.split('/'), name], guid: `${n}-x`, typeGuid: `type-${kind}`, kind, inScope: true, declaration,
  });
  const report = (raw: RawMirror): string => {
    const c = fromCollected(raw, undefined, OPTS);
    return formatExport(dir, writeSnapshot(dir, c.snapshot, c.treeOrder, { dryRun: true }), c, true, 1);
  };

  it('counts image files and does not list a mirrored network variable list as missing', () => {
    const raw = rawProject();
    for (let i = 0; i < 30; i++) raw.objects.unshift(extra('imageFile', 100 + i, `pic${i}.png`));
    raw.objects.push(extra('nvlReceiver', 200, 'NVL_In', 'VAR_GLOBAL\nEND_VAR\n'));
    const text = report(raw);
    expect(text).toContain(`IL_Old (IL body), ${APP}/Recipe Manager, 30 image file(s)\n`);
    expect(text).not.toContain('pic0.png');
    expect(text).toContain(`added    ${APP}/NVL_In.st`);
    expect(text.split('Not mirrored')[1]).not.toContain('NVL_In');
  });

  it('names the content that is never in the mirror', () => {
    expect(report(rawProject())).toContain('Never in the mirror: parameters and I/O mappings of 1 device(s); network settings of variable lists');
    const raw = rawProject();
    raw.objects = [find(raw, 'PLC_PRG')];
    expect(report(raw)).not.toMatch(/Never in the mirror|Not mirrored/);
  });

  it('does not report a kind that the older mirror did not know', () => {
    const raw = rawProject();
    raw.objects.push({ ...extra('nvlReceiver', 200, 'NVL_In', 'VAR_GLOBAL\nEND_VAR\n') });
    const old = snap(raw);
    old.manifest.objects[old.manifest.objects.length - 1].kind = 'unsupported';
    expect(diffSnapshots(old, snap(raw)).objects).toEqual([]);
  });
});

describe('mirror scope', () => {
  const paths = [APP, `${APP}/Utils`, `${APP}/Utils/F_Scale`, `${APP}/UtilsOld`];

  it('matches a subtree or a glob with everything below', () => {
    expect(paths.filter(scopeMatcher(`${APP}/Utils`))).toEqual([paths[1], paths[2]]);
    expect(paths.filter(scopeMatcher('**/Util?'))).toEqual([paths[1], paths[2]]);
    expect(scopeMatcher('**/FB_*')(`${APP}/FB_Pump/M_Start`)).toBe(true);
    expect(paths.filter(scopeMatcher(null))).toEqual(paths);
  });

  it('resolves shortened paths', () => {
    expect(resolveScope('Application/Utils', paths)).toBe(`${APP}/Utils`);
    expect(() => resolveScope('Nope', paths)).toThrow(/not found/);
    expect(() => resolveScope('X', ['a/X', 'b/X'])).toThrow(/ambiguous/);
  });

  it('refuses a glob without a match', () => {
    const raw = rawProject();
    raw.objects.forEach((o) => { o.inScope = false; });
    expect(() => fromCollected(raw, '**/ZZ*', OPTS)).toThrow(/No object matches/);
  });
});

describe('mirror writer', () => {
  it('is deterministic and reports an unchanged second run', () => {
    const r1 = writeSnapshot(dir, snap(), order());
    const t1 = tree(dir);
    expect(r1.added).toHaveLength(Object.keys(t1).length - 1);
    const r2 = writeSnapshot(dir, snap(), order());
    expect([r2.added, r2.changed, r2.removed]).toEqual([[], [], []]);
    expect(r2.unchanged).toBe(r1.added.length);
    expect(tree(dir)).toEqual(t1);
    const other = path.join(dir, 'again');
    writeSnapshot(other, snap(), order());
    expect(tree(other)).toEqual(t1);
    expect(t1['mirror.json']).not.toContain('incomplete');
  });

  it('plans a dry run without writing', () => {
    const target = path.join(dir, 'new');
    expect(writeSnapshot(target, snap(), order(), { dryRun: true }).added.length).toBeGreaterThan(10);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('prunes only its own files', () => {
    writeSnapshot(dir, snap(), order());
    fs.mkdirSync(path.join(dir, '.git'));
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref');
    fs.writeFileSync(path.join(dir, APP, 'Utils', 'notes.md'), 'mine');
    const raw = rawProject();
    raw.objects = raw.objects.filter((o) => o.segments[3] !== 'FB_Pump' && o.segments[4] !== 'F_Scale');
    const r = writeSnapshot(dir, snap(raw), order(raw));
    expect(r.removed).toContain(`${APP}/Utils/F_Scale.st`);
    expect(r.removed).toHaveLength(6);
    const t = tree(dir);
    expect(t['.git/HEAD']).toBe('ref');
    expect(t[`${APP}/Utils/notes.md`]).toBe('mine');
    expect(t[`${APP}/Utils/F_Scale.st`]).toBeUndefined();
    expect(fs.existsSync(path.join(dir, APP, 'FB_Pump'))).toBe(false); // empty folder removed
  });

  it('refuses foreign folders and foreign files', () => {
    fs.writeFileSync(path.join(dir, 'x.txt'), 'x');
    expect(() => writeSnapshot(dir, snap(), order())).toThrow(/not a source mirror/);
    expect(Object.keys(tree(dir))).toEqual(['x.txt']);
    fs.rmSync(path.join(dir, 'x.txt'));
    writeSnapshot(dir, snap(), order());
    const raw = rawProject();
    find(raw, 'ST_Recipe').segments = [...APP.split('/'), 'ST_New'];
    const foreign = path.join(dir, APP, 'ST_New.st');
    fs.writeFileSync(foreign, 'mine');
    const before = tree(dir);
    expect(() => writeSnapshot(dir, snap(raw), order(raw))).toThrow(/not part of the mirror/);
    expect(tree(dir)).toEqual(before);
  });

  it('refuses a manifest that points outside the folder', () => {
    const outside = path.join(dir, 'outside.txt');
    fs.writeFileSync(outside, 'keep');
    const m = path.join(dir, 'm');
    writeSnapshot(m, snap(), order());
    const manifest = path.join(m, 'mirror.json');
    const good = fs.readFileSync(manifest, 'utf8');
    for (const file of ['../outside.txt', outside, '']) {
      const bad = JSON.parse(good);
      bad.objects[0].files = [{ file, sha256: '' }];
      fs.writeFileSync(manifest, JSON.stringify(bad));
      expect(() => writeSnapshot(m, snap(), order())).toThrow(/outside the mirror folder/);
    }
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
  });

  it('accepts a CRLF checkout as unchanged', () => {
    writeSnapshot(dir, snap(), order());
    const f = path.join(dir, APP, 'GVL.st');
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/\n/g, '\r\n'));
    expect(writeSnapshot(dir, snap(), order()).changed).toEqual([]);
    expect(diffSnapshots(loadSnapshot(dir), snap()).objects).toEqual([]);
  });

  it('can repeat an interrupted export', () => {
    writeSnapshot(dir, snap(), order());
    fs.writeFileSync(path.join(dir, 'mirror.json'), JSON.stringify({ ...readManifest(dir), incomplete: true }));
    expect(() => loadSnapshot(dir)).toThrow(/interrupted/);
    writeSnapshot(dir, snap(), order());
    expect(loadSnapshot(dir).manifest.incomplete).toBeUndefined();
  });

  it('keeps everything outside the scope', () => {
    writeSnapshot(dir, snap(), order());
    const raw = rawProject();
    find(raw, 'F_Scale').implementation = 'F_Scale := 2.0;';
    find(raw, 'PLC_PRG').implementation = 'changed outside;';
    raw.objects = raw.objects.filter((o) => o.segments[3] !== 'GVL');
    const c = fromCollected(scoped(raw, `${APP}/Utils`), 'Application/Utils', OPTS);
    const r = writeSnapshot(dir, c.snapshot, c.treeOrder, { scope: c.scope });
    expect(r.changed).toEqual([`${APP}/Utils/F_Scale.st`]);
    expect(r.removed).toEqual([]);
    const man = readManifest(dir)!;
    expect(man.scopes).toBeUndefined();
    expect(new Set(man.objects.map((o) => o.path))).toEqual(new Set(order()));
    expect(tree(dir)[`${APP}/PLC_PRG.st`]).not.toContain('changed outside');
  });

  it('remembers that only a scope was exported and diffs only that', () => {
    const c = fromCollected(scoped(rawProject(), `${APP}/Utils`), 'Application/Utils', OPTS);
    writeSnapshot(dir, c.snapshot, c.treeOrder, { scope: c.scope });
    expect(loadSnapshot(dir).manifest.scopes).toEqual([`${APP}/Utils`]);
    expect(diffSnapshots(loadSnapshot(dir), snap())).toEqual({ objects: [], unchanged: 2 });
    writeSnapshot(dir, snap(), order());
    expect(loadSnapshot(dir).manifest.scopes).toBeUndefined();
  });

  it('neither deletes nor reports the other files with includeNonText=false', () => {
    writeSnapshot(dir, snap(), order());
    const before = Object.keys(tree(dir));
    const raw = rawProject();
    for (const o of raw.objects) { // as the collector returns it
      delete o.textlist;
      delete o.visualization;
      delete o.tasks;
      delete o.libraries;
    }
    const textOnly = snap(raw, { includeNonText: false });
    expect([...textOnly.files.keys()].every((f) => f.endsWith('.st'))).toBe(true);
    const r = writeSnapshot(dir, textOnly, order());
    expect([r.added, r.changed, r.removed]).toEqual([[], [], []]);
    expect(Object.keys(tree(dir))).toEqual(before);
    const fresh = path.join(dir, 'fresh');
    writeSnapshot(fresh, textOnly, order());
    expect(diffSnapshots(loadSnapshot(fresh), snap()).objects).toEqual([]);
  });

  it('keeps the old file of an object that could not be read', () => {
    writeSnapshot(dir, snap(), order());
    const raw = rawProject();
    const vis = find(raw, 'VIS_Main');
    delete vis.visualization;
    vis.error = 'could not be read completely: x';
    const s = snap(raw);
    expect(s.warnings).toEqual([`${APP}/VIS_Main: could not be read completely: x`]);
    expect(writeSnapshot(dir, s, order()).removed).toEqual([]);
    expect(fs.existsSync(path.join(dir, APP, 'VIS_Main.visu.json'))).toBe(true);
  });
});

describe('collector script', () => {
  it('renders with the read-only helper set and the scope payload', () => {
    const sm = new ScriptManager(path.join(__dirname, '..', '..', 'src', 'scripts'));
    const script = sm.prepareScriptWithHelpers('mirror_collect', collectParams('C:\\Temp\\Demo.project', '/**/FB_*/', false), COLLECT_HELPERS);
    expect(script).not.toMatch(/"\{[A-Z][A-Z0-9_]+\}"/);
    expect(script).not.toContain('ensure_project_open(');
    expect(script).toContain('INCLUDE_NON_TEXT = "0"');
    const decode = (b64: string) => JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    const payload = decode(/SCOPE_B64 = "([^"]+)"/.exec(script)![1]);
    expect(payload.path).toBeNull();
    expect(new RegExp(payload.regex, 'i').test(`${APP}/FB_Pump/M_Start`)).toBe(true);
    expect(decode(collectParams('x', 'Application\\Utils', true).SCOPE_B64)).toEqual({ path: 'Application/Utils', regex: null });
  });
});
