import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { validateConfigureTask, formatTaskList, formatConfigureTaskResult, ConfigureTaskPayload } from '../../src/tasks';
import { encodePayload } from '../../src/pou-edit';
import { ScriptManager } from '../../src/script-manager';

const base = (over: Partial<ConfigureTaskPayload> = {}): ConfigureTaskPayload => ({
  applicationPath: '', taskName: 'MainTask', create: false, addPous: [], removePous: [], dryRun: false, ...over,
});

describe('validateConfigureTask', () => {
  it('accepts a plain program call change', () => {
    expect(validateConfigureTask(base({ addPous: ['PRG_A'] }))).toBeNull();
  });
  it('rejects a non-IEC interval and interval on a non-cyclic task', () => {
    expect(validateConfigureTask(base({ interval: '20ms' }))).toMatch(/IEC time literal/);
    expect(validateConfigureTask(base({ interval: 't#20ms', kind: 'Freewheeling' }))).toMatch(/only to Cyclic/);
    expect(validateConfigureTask(base({ interval: 'T#1S500MS' }))).toBeNull();
  });
  it('rejects position without addPous, overlapping lists and a no-op', () => {
    expect(validateConfigureTask(base({ position: 0, removePous: ['X'] }))).toMatch(/position needs addPous/);
    expect(validateConfigureTask(base({ addPous: ['A'], removePous: ['A'] }))).toMatch(/both/);
    expect(validateConfigureTask(base())).toMatch(/Nothing to change/);
  });
});

describe('task formatting', () => {
  const task = { name: 'MainTask', kind: 'Cyclic', interval: 't#20ms', priority: '1', event: null, pous: ['PLC_PRG', 'PRG_Io'] };
  it('lists calls in order', () => {
    const t = formatTaskList({ application: 'Application', hasTaskConfiguration: true, tasks: [task] });
    expect(t).toContain('- MainTask (Cyclic, interval t#20ms, priority 1)');
    expect(t).toContain('1. PLC_PRG  2. PRG_Io');
    expect(formatTaskList({ application: 'App', hasTaskConfiguration: false, tasks: [] })).toMatch(/no Task Configuration/);
  });
  it('hides the interval of non-cyclic tasks', () => {
    const t = formatTaskList({ application: 'A', hasTaskConfiguration: true, tasks: [{ ...task, kind: 'Event', event: 'PLC_PRG.xTrig' }] });
    expect(t).toContain('- MainTask (Event, priority 1, event PLC_PRG.xTrig)');
  });
  it('shows before/after and warnings', () => {
    const t = formatConfigureTaskResult({ dryRun: true, created: false, before: { ...task, pous: ['PLC_PRG'] }, after: task, warnings: ["'X' is not called"] });
    expect(t).toMatch(/^Dry run for task 'MainTask'/);
    expect(t).toContain('Planned:');
    expect(t).toContain("Warning: 'X' is not called");
    expect(t).not.toContain('Compile recommended');
  });
  it('reports the removal call that worked', () => {
    const t = formatConfigureTaskResult({ dryRun: false, created: false, before: task, after: { ...task, pous: ['PLC_PRG'] }, warnings: [], removedWith: ['del pous[i]'] });
    expect(t).toContain('Removed via: del pous[i]');
    expect(t).toContain('Compile recommended');
  });
});

describe('task and library scripts', () => {
  const sm = new ScriptManager(path.join(__dirname, '../../src/scripts'));
  it('configure_task resolves all placeholders and includes its helpers', () => {
    const b64 = encodePayload(base({ addPous: ['PRG_Ő'] }));
    const script = sm.prepareScriptWithHelpers(
      'configure_task', { PROJECT_FILE_PATH: 'C:/p.project', PAYLOAD_B64: b64 },
      ['_text_utils', 'ensure_project_open', 'find_object_by_path', '_pou_text_utils', '_task_utils']
    );
    expect(script).toContain('def tk_find_pou');
    expect(script).toContain('def pt_decode_payload');
    expect(script).not.toMatch(/\{(PAYLOAD_B64|PROJECT_FILE_PATH)\}/);
  });
  it('remove_library uses the shared Library Manager resolution', () => {
    const script = sm.prepareScriptWithHelpers(
      'remove_library', { PROJECT_FILE_PATH: 'C:/p.project', LIBRARY_NAME: 'Util', LIBRARY_MANAGER_PATH: '', DRY_RUN: '1' },
      ['_text_utils', 'ensure_project_open', 'find_object_by_path', '_libman_utils']
    );
    expect(script).toContain('def lm_resolve');
    expect(script).toContain('lib_manager.remove_library(ref_name)');
    expect(script).not.toMatch(/\{(LIBRARY_NAME|LIBRARY_MANAGER_PATH|DRY_RUN)\}/);
  });
});
