import { describe, it, expect } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';
import { parseHeader, validateCompose, formatComposeResult, ComposePayload } from '../../src/pou-compose';
import { globToRegex, formatBrowse, BrowseNode } from '../../src/browse';
import { filterByObject, formatObjectCheck, CompileSummary } from '../../src/compile-messages';
import { encodePayload } from '../../src/pou-edit';
import { ScriptManager } from '../../src/script-manager';

const fb = (over: Partial<ComposePayload> = {}): ComposePayload => ({
  parentPath: 'Application', name: 'FB_Pump', type: 'FunctionBlock',
  declaration: '{attribute \'hide\'}\r\nFUNCTION_BLOCK PUBLIC FB_Pump EXTENDS FB_Base\r\nVAR_INPUT\r\n\txStart : BOOL;\r\nEND_VAR',
  children: [], mode: 'upsert', removeMissingChildren: false, dryRun: false, ...over,
});

describe('parseHeader', () => {
  it('skips pragmas, comments and modifiers and reads the type', () => {
    expect(parseHeader('(* c *)\n// x\nMETHOD PRIVATE Start : BOOL\nVAR\nEND_VAR')).toEqual({ keyword: 'METHOD', name: 'Start', type: 'BOOL' });
    expect(parseHeader('PROPERTY Speed : ARRAY[0..3] OF REAL;')).toEqual({ keyword: 'PROPERTY', name: 'Speed', type: 'ARRAY[0..3] OF REAL' });
    expect(parseHeader('FUNCTION_BLOCK ABSTRACT FB_Base')).toEqual({ keyword: 'FUNCTION_BLOCK', name: 'FB_Base', type: undefined });
    expect(parseHeader('   ')).toBeNull();
  });
});

describe('validateCompose', () => {
  it('accepts a function block with method, property and action and fills propertyType', () => {
    const p = fb({ children: [
      { kind: 'Method', name: 'Start', declaration: 'METHOD Start : BOOL', implementation: 'Start := TRUE;' },
      { kind: 'Property', name: 'Speed', declaration: 'PROPERTY Speed : REAL', get: { implementation: 'Speed := 1.0;' }, set: false },
      { kind: 'Action', name: 'Reset', implementation: 'xStart := FALSE;' },
    ] });
    expect(validateCompose(p)).toBeNull();
    expect(p.children[1].propertyType).toBe('REAL');
    const f = fb({ type: 'Function', name: 'F_Scale', declaration: 'FUNCTION F_Scale : REAL' });
    expect(validateCompose(f)).toBeNull();
    expect(f.returnType).toBe('REAL');
  });
  it('rejects a header that does not match type or name', () => {
    expect(validateCompose(fb({ type: 'Program' }))).toMatch(/needs a declaration starting with PROGRAM/);
    expect(validateCompose(fb({ name: 'FB_Other' }))).toMatch(/header names 'FB_Pump'/);
    expect(validateCompose(fb({ name: 'fb_pump' }))).toBeNull();
  });
  it('rejects functions without return type or with children', () => {
    expect(validateCompose(fb({ type: 'Function', name: 'F', declaration: 'FUNCTION F' }))).toMatch(/return type/);
    expect(validateCompose(fb({ type: 'Function', name: 'F', declaration: 'FUNCTION F : INT', children: [{ kind: 'Action', name: 'A', implementation: '' }] }))).toMatch(/cannot have/);
  });
  it('rejects wrong child headers, duplicates and misplaced accessors', () => {
    expect(validateCompose(fb({ children: [{ kind: 'Method', name: 'M', declaration: 'PROPERTY M : INT' }] }))).toMatch(/must start with METHOD/);
    expect(validateCompose(fb({ children: [{ kind: 'Property', name: 'P', declaration: 'PROPERTY P' }] }))).toMatch(/needs a type/);
    expect(validateCompose(fb({ children: [
      { kind: 'Action', name: 'A', implementation: '' }, { kind: 'Action', name: 'a', implementation: '' },
    ] }))).toMatch(/listed twice/);
    expect(validateCompose(fb({ children: [{ kind: 'Action', name: 'A', declaration: 'VAR END_VAR' }] }))).toMatch(/no declaration/);
    expect(validateCompose(fb({ children: [{ kind: 'Property', name: 'P', declaration: 'PROPERTY P : INT', get: false, set: false }] }))).toMatch(/at least one accessor/);
  });
});

describe('formatComposeResult', () => {
  it('reports a type change with warnings and backup', () => {
    const t = formatComposeResult({
      dryRun: true, existed: true, typeChange: true, oldKind: 'PROGRAM', newKind: 'FUNCTION_BLOCK', pouPath: 'Application/P',
      created: [], replaced: [], kept: [], removed: [], carried: ['M1'], dropped: [], warnings: ["Task 'MainTask' calls 'P'"], backup: null,
    });
    expect(t).toMatch(/^Dry run for Application\/P: would be re-created as FUNCTION_BLOCK \(was PROGRAM\)/);
    expect(t).toContain('Carried over: M1');
    expect(t).toContain("Warning: Task 'MainTask' calls 'P'");
  });
});

describe('browse', () => {
  const nodes: BrowseNode[] = [
    { path: 'Device', name: 'Device', kind: 'Device', depth: 1 },
    { path: 'Device/Plc Logic', name: 'Plc Logic', kind: 'Object', depth: 2 },
    { path: 'Device/Plc Logic/Application', name: 'Application', kind: 'Application', depth: 3 },
    { path: 'Device/Plc Logic/Application/FB_Pump', name: 'FB_Pump', kind: 'FUNCTION_BLOCK', depth: 4 },
    { path: 'Device/Plc Logic/Application/Pumps/fb_valve', name: 'fb_valve', kind: 'FUNCTION_BLOCK', depth: 5 },
    { path: 'Device/Plc Logic/Application/GVL', name: 'GVL', kind: 'VAR_GLOBAL', depth: 4 },
  ];
  it('matches globs case-insensitively across levels', () => {
    expect(globToRegex('**/FB_*').test('Device/Plc Logic/Application/Pumps/fb_valve')).toBe(true);
    expect(globToRegex('Device/*/Application').test('Device/Plc Logic/Application')).toBe(true);
    expect(globToRegex('*/FB_*').test('Device/Plc Logic/Application/FB_Pump')).toBe(false);
    expect(globToRegex('**').test('a/b/c')).toBe(true);
  });
  it('formats a tree and glob hits', () => {
    expect(formatBrowse('(project)', nodes, { maxResults: 500 })).toContain('      - FB_Pump (FUNCTION_BLOCK)');
    const g = formatBrowse('(project)', nodes, { glob: '**/FB_*', maxResults: 1 });
    expect(g).toMatch(/^2 object\(s\) under \(project\) match/);
    expect(g).toContain('... 1 more');
    expect(formatBrowse('(project)', nodes, { glob: '**/Nope', maxResults: 5 })).toMatch(/No object/);
    const withMembers = [...nodes, { path: 'Device/Plc Logic/Application/FB_Pump/Start', name: 'Start', kind: 'METHOD', depth: 5 }];
    const gm = formatBrowse('(project)', withMembers, { glob: '**/FB_Pump', maxResults: 50, includeMembers: true });
    expect(gm).toContain('(+1 member(s))');
    expect(gm).toContain('FB_Pump/Start (METHOD)');
  });
});

describe('compile message filter', () => {
  const m = (object: string, severity = 'error') => ({ severity, text: 'x', object });
  const summary: CompileSummary = {
    parsed: true, reliable: true,
    messages: [m('Device/Plc Logic/Application/FB_Pump'), m('Device/Plc Logic/Application/FB_Pump/Start'), m('Device/Plc Logic/Application/FB_PumpX')],
    errors: [m('Device/Plc Logic/Application/FB_Pump'), m('Device/Plc Logic/Application/FB_Pump/Start'), m('Device/Plc Logic/Application/FB_PumpX')],
    warnings: [],
  };
  it('keeps the object and its children only (segment match)', () => {
    const f = filterByObject(summary, 'Application/FB_Pump');
    expect(f.errors.length).toBe(2);
    expect(formatObjectCheck(f, 'Application/FB_Pump')).toMatch(/2 error\(s\), 0 warning\(s\)/);
  });
});

describe('step 2 scripts and resources', () => {
  const sm = new ScriptManager(path.join(__dirname, '../../src/scripts'));
  it('compose_pou interpolates with its helpers', () => {
    const script = sm.prepareScriptWithHelpers(
      'compose_pou', { PROJECT_FILE_PATH: 'C:/p.project', PAYLOAD_B64: encodePayload(fb()) },
      ['_text_utils', 'ensure_project_open', 'find_object_by_path', '_pou_text_utils', '_task_utils', '_backup_utils']
    );
    expect(script).toContain('def bk_restore');
    expect(script).toContain('def tk_pou_names');
    expect(script).not.toMatch(/\{(PAYLOAD_B64|PROJECT_FILE_PATH)\}/);
  });
  it('browse_project interpolates', () => {
    const script = sm.prepareScriptWithHelpers(
      'browse_project', { PROJECT_FILE_PATH: 'C:/p.project', ROOT_PATH: '', MAX_DEPTH: '10', INCLUDE_MEMBERS: '0' },
      ['_text_utils', 'require_project_open', 'find_object_by_path', '_pou_text_utils']
    );
    expect(script).not.toMatch(/\{(ROOT_PATH|MAX_DEPTH|INCLUDE_MEMBERS)\}/);
  });
  it('guide resources exist', () => {
    for (const f of ['st-dialect.md', 'workflow.md']) {
      expect(fs.readFileSync(path.join(__dirname, '../../src/resources', f), 'utf8').length).toBeGreaterThan(500);
    }
  });
});
