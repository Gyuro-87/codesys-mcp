import { describe, it, expect } from 'vitest';
import { RawMirror, buildSnapshot } from '../../src/mirror/format';
import { formatImport, parseStFile, planImport } from '../../src/mirror/import';
import { ImportXmlResult, formatXmlImport, listXmlObjects } from '../../src/mirror/plcopen';
import { find, rawProject } from '../fixtures/mirror/raw-project';

const APP = 'Device/Plc Logic/Application';
const snap = (raw: RawMirror, scopes?: string[]) =>
  buildSnapshot(raw, { tool: 't', codesysVersion: 'c', includeNonText: true, scopes });
const without = (raw: RawMirror, ...paths: string[]): RawMirror => {
  raw.objects = raw.objects.filter((o) => !paths.some((p) => `${o.segments.join('/')}/`.startsWith(`${APP}/${p}/`)));
  return raw;
};

describe('parseStFile', () => {
  it('splits the sections', () => {
    expect(parseStFile('(*@mirror DECLARATION*)\nPROGRAM P\n(*@mirror IMPLEMENTATION*)\na := 1;\n'))
      .toEqual({ declaration: 'PROGRAM P\n', implementation: 'a := 1;\n' });
    expect(parseStFile('(*@mirror DECLARATION*)\r\nVAR_GLOBAL\r\nEND_VAR\r\n')).toEqual({ declaration: 'VAR_GLOBAL\nEND_VAR\n' });
    expect(parseStFile('(*@mirror IMPLEMENTATION*)\nx;\n')).toEqual({ implementation: 'x;\n' });
    expect(parseStFile('(*@mirror DECLARATION*)\n(*@mirror IMPLEMENTATION*)\n')).toEqual({ declaration: '', implementation: '' });
    expect(parseStFile('(*@mirror DECLARATION*)\nPROGRAM P\n(*@mirror IMPLEMENTATION unsupported=IL*)\n'))
      .toEqual({ declaration: 'PROGRAM P\n', opaque: 'unsupported' });
  });

  it('refuses damaged files', () => {
    expect(parseStFile('PROGRAM P\n')).toBeNull();
    expect(parseStFile('(*@mirror IMPLEMENTATION external=a.plcopen.xml*)\nx := 1;\n')).toBeNull();
  });
});

describe('planImport', () => {
  it('has nothing to do for an equal project', () => {
    const plan = planImport(snap(rawProject()), snap(rawProject()), { deleteMissing: true });
    expect(plan.ops).toEqual([]);
    expect(plan.refused).toEqual([]);
    expect(plan.notImported).toEqual([]);
    expect(plan.unchanged).toBe(20);
  });

  it('writes only the changed section, by GUID', () => {
    const live = rawProject();
    find(live, 'PLC_PRG').implementation = 'other();\n';
    const plan = planImport(snap(rawProject()), snap(live));
    expect(plan.ops).toEqual([{
      op: 'write', path: `${APP}/PLC_PRG`, name: 'PLC_PRG', kind: 'program', guid: find(live, 'PLC_PRG').guid,
      implementation: 'fbPump(bStart := GVL.bEnable);\n',
    }]);
    expect(plan.diffs[0].diffs[0].lines).toContain('-other();');
  });

  it.each(['nvlReceiver', 'unsupported'])('never writes a received network variable list (%s in the mirror)', (kind) => {
    const withNvl = (k: string, declaration: string): RawMirror => {
      const raw = rawProject();
      raw.objects.push({ ...find(raw, 'GVL'), segments: [...APP.split('/'), 'NVL_In'], guid: 'nvl-in', typeGuid: 't', kind: k, declaration });
      return raw;
    };
    const plan = planImport(
      snap(withNvl(kind, 'VAR_GLOBAL\n\ta : INT;\nEND_VAR\n')), snap(withNvl('nvlReceiver', 'VAR_GLOBAL\nEND_VAR\n')), { deleteMissing: true });
    expect(plan.ops).toEqual([]);
    expect(plan.notImported).toHaveLength(1);
    expect(plan.notImported[0]).toMatch(/NVL_In \(.*\.gvl file/);
  });

  it('creates missing objects with parents first', () => {
    const plan = planImport(snap(rawProject()), snap(without(rawProject(), 'FB_Pump', 'Utils')));
    expect(plan.refused).toEqual([]);
    expect(plan.ops.map((o) => `${o.op} ${o.name}`)).toEqual([
      'create FB_Pump', 'create M_Start', 'create Speed', 'write Get', 'create A_Reset', 'folder Utils', 'create F_Scale',
    ]);
    expect(plan.ops[0].parentGuid).toBe(find(rawProject(), 'Application').guid);
    expect(plan.ops[1].parentGuid).toBeUndefined();
    expect(plan.ops[2]).toMatchObject({ propertyType: 'REAL', accessors: ['Get'] });
  });

  it('refuses what cannot be rebuilt', () => {
    const live = without(rawProject(), 'CFC_Mixer', 'IL_Old', 'TL_Status');
    live.objects = live.objects.filter((o) => o !== find(live, 'Get'));
    const plan = planImport(snap(rawProject()), snap(live));
    expect(plan.ops).toEqual([]);
    expect(plan.refused.map((r) => r.path.split('/').pop())).toEqual(['Get', 'CFC_Mixer', 'IL_Old', 'TL_Status']);
  });

  it('says that a graphical accessor of a re-created property is empty', () => {
    const mirror = rawProject();
    Object.assign(find(mirror, 'Get'), { language: 'IL', implementation: undefined });
    const plan = planImport(snap(mirror), snap(without(rawProject(), 'FB_Pump/Speed')));
    expect(plan.ops).toMatchObject([{ op: 'create', name: 'Speed', accessors: ['Get'] }]);
    expect(plan.refused[0].reason).toContain('EMPTY ST body');
  });

  it('never converts a language or a POU type', () => {
    const live = rawProject();
    Object.assign(find(live, 'PLC_PRG'), { language: 'FBD', implementation: undefined });
    find(live, 'FB_Pump').declaration = 'PROGRAM FB_Pump\n';
    const plan = planImport(snap(rawProject()), snap(live));
    expect(plan.ops).toEqual([]);
    expect(plan.notImported).toEqual([]);
    expect(plan.refused.map((r) => r.reason).join('|')).toMatch(/language differs: FBD.*ST.*\|.*is a program/);
  });

  it('refuses a renamed object once and keeps its members out of the plan', () => {
    const live = rawProject();
    for (const o of live.objects) if (o.segments[3] === 'FB_Pump') o.segments[3] = 'FB_Motor';
    find(live, 'FB_Motor').declaration = 'FUNCTION_BLOCK FB_Motor\n';
    const plan = planImport(snap(rawProject()), snap(live), { deleteMissing: true });
    expect(plan.ops).toEqual([]);
    expect(plan.refused).toHaveLength(1);
    expect(plan.refused[0].reason).toContain('FB_Motor');
  });

  it('matches a re-created object by its path', () => {
    const live = rawProject();
    find(live, 'GVL').guid = 'ffffffff-0000-0000-0000-000000000000';
    find(live, 'GVL').declaration = 'VAR_GLOBAL\nEND_VAR\n';
    expect(planImport(snap(rawProject()), snap(live)).ops).toMatchObject([
      { op: 'write', guid: 'ffffffff-0000-0000-0000-000000000000' },
    ]);
  });

  it('lists or deletes extra objects, owners only', () => {
    const mirror = snap(without(rawProject(), 'FB_Pump', 'VIS_Main'));
    const kept = planImport(mirror, snap(rawProject()));
    expect(kept.ops).toEqual([]);
    expect(kept.extra).toEqual([`${APP}/FB_Pump`]);
    expect(planImport(mirror, snap(rawProject()), { deleteMissing: true }).ops).toMatchObject([{ op: 'delete', name: 'FB_Pump' }]);
  });

  it('respects the scope and a partly exported mirror', () => {
    const live = rawProject();
    find(live, 'PLC_PRG').implementation = 'x;\n';
    find(live, 'F_Scale').implementation = 'y;\n';
    expect(planImport(snap(rawProject()), snap(live), { scope: 'Application/Utils' }).ops.map((o) => o.name)).toEqual(['F_Scale']);
    const part = rawProject();
    for (const o of part.objects) o.inScope = o.segments.includes('Utils');
    const plan = planImport(snap(part, [`${APP}/Utils`]), snap(live), { deleteMissing: true });
    expect(plan.ops.map((o) => `${o.op} ${o.name}`)).toEqual(['write F_Scale']);
  });

  it('reports differing content that is never imported', () => {
    const live = rawProject();
    find(live, 'TL_Status').textlist!.rows[0].text = 'An';
    find(live, 'CFC_Mixer').xml = find(live, 'CFC_Mixer').xml!.replace('x="10"', 'x="99"');
    const plan = planImport(snap(rawProject()), snap(live));
    expect(plan.ops).toEqual([]);
    expect(plan.notImported).toEqual([`${APP}/CFC_Mixer (CFC body)`, `${APP}/TL_Status`]);
    expect(formatImport(plan, { mirror: 'm', project: 'p' }, true, [])).toContain('Nothing to import.');
  });

  it('refuses a hand-edited file with a wrong name, damaged markers or no file', () => {
    const mirror = snap(rawProject());
    mirror.files.set(`${APP}/PLC_PRG.st`, '(*@mirror DECLARATION*)\nPROGRAM Other\n(*@mirror IMPLEMENTATION*)\n');
    mirror.files.set(`${APP}/GVL.st`, 'VAR_GLOBAL\nEND_VAR\n');
    mirror.files.delete(`${APP}/ST_Recipe.st`);
    const plan = planImport(mirror, snap(rawProject()), { deleteMissing: true });
    expect(plan.ops).toEqual([]);
    expect(plan.refused.map((r) => r.reason).join('|')).toMatch(/names 'Other'.*\|.*damaged\|.*missing in the mirror folder/);
  });
});

describe('PLCopenXML', () => {
  const xml = `<?xml version="1.0"?>
<project xmlns="http://www.plcopen.org/xml/tc6_0200"><types><dataTypes><dataType name="ST_A"/></dataTypes>
<pous><pou name="FB_A" pouType="functionBlock"><actions><action name="X"/></actions><addData><data><Method name="M"/></data></addData></pou></pous></types>
<!-- <pou name="NO"/> --><addData><data name="http://x/globalvars"><globalVars name="GVL"><variable name="b"/></globalVars></data>
<data><Interface name="I_A"><Methods/></Interface></data><data><union name="U_A"/></data></addData></project>`;

  it('lists the objects without their members', () => {
    expect(listXmlObjects(xml).map((o) => `${o.kind} ${o.name}`))
      .toEqual(['DUT ST_A', 'POU FB_A', 'GVL GVL', 'interface I_A', 'DUT U_A']);
  });

  it('refuses other files', () => {
    expect(() => listXmlObjects('<project><pou name="A"/></project>')).toThrow(/PLCopenXML/);
    expect(() => listXmlObjects('hello')).toThrow(/PLCopenXML/);
  });

  it('shows the effect of each conflict mode in the dry run', () => {
    const r: ImportXmlResult = {
      dryRun: true, target: APP, added: [], replaced: [], skipped: [], warnings: [], backups: [],
      conflicts: [{ name: 'FB_A', path: `${APP}/U/FB_A`, blocked: null }, { name: 'GVL', path: `${APP}/GVL`, blocked: 'why' }],
    };
    const text = formatXmlImport('f.xml', listXmlObjects(xml), 'replace', r);
    expect(text).toContain(`FB_A [POU]: REPLACES ${APP}/U/FB_A`);
    expect(text).toContain('GVL [GVL]: exists at');
    expect(text).toContain('SKIPPED: why');
    expect(text).toContain('ST_A [DUT]: new');
    expect(formatXmlImport('f.xml', listXmlObjects(xml), 'skip', r)).toContain('skipped');
  });
});
