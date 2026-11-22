import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { checkIdentifier, formatRefactorResult } from '../../src/refactor';
import { encodePayload } from '../../src/pou-edit';
import { ScriptManager } from '../../src/script-manager';

describe('checkIdentifier', () => {
  it('accepts IEC identifiers and rejects others', () => {
    expect(checkIdentifier('rSpeed_2')).toBeNull();
    expect(checkIdentifier('2x')).toMatch(/not a valid/);
    expect(checkIdentifier('a.b')).toMatch(/not a valid/);
    expect(checkIdentifier('a__b')).toMatch(/'__'/);
  });
});

describe('formatRefactorResult', () => {
  it('lists affected objects in a dry run', () => {
    const t = formatRefactorResult({ kind: 'variable', rename: 'FB_Motor.rSpeed -> rSpeedX', dryRun: true,
      affected: ['Smoke/Device/Plc Logic/Application/FB_Motor', 'Smoke/Device/Plc Logic/Application/FB_Motor/Start'], taskCalls: [] });
    expect(t).toMatch(/^Dry run: FB_Motor.rSpeed -> rSpeedX would change 2 object\(s\)/);
    expect(t).toContain('- Smoke/Device/Plc Logic/Application/FB_Motor/Start');
  });
  it('reports changes and task calls', () => {
    const t = formatRefactorResult({ kind: 'object', rename: 'PRG_B -> PRG_BX', dryRun: false, affected: [],
      modified: ['App/PRG_B'], taskCalls: ['FastTask'], taskCallsByRefactoring: ['MainTask'] });
    expect(t).toContain('1 object(s) changed. Project saved.');
    expect(t).toContain('Task calls updated by the tool: FastTask');
    expect(t).toContain('Task calls already updated by the refactoring: MainTask');
  });
});

describe('refactor_rename script', () => {
  it('interpolates with its helpers', () => {
    const sm = new ScriptManager(path.join(__dirname, '../../src/scripts'));
    const script = sm.prepareScriptWithHelpers(
      'refactor_rename', { PROJECT_FILE_PATH: 'C:/p.project', PAYLOAD_B64: encodePayload({ kind: 'object', objectPath: 'Application/P', newName: 'Q' }) },
      ['_text_utils', 'ensure_project_open', 'find_object_by_path', '_pou_text_utils', '_task_utils', '_refactor_utils']
    );
    expect(script).toContain('def rf_perform');
    expect(script).toContain('def tk_rename_call');
    expect(script).not.toMatch(/\{(PAYLOAD_B64|PROJECT_FILE_PATH)\}/);
  });
});
