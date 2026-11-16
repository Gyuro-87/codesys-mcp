import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { formatVisuIndex, formatCreateResult, formatStartResult, VisuSummary } from '../../src/visu';
import { ScriptManager } from '../../src/script-manager';

const app = 'Device/Plc Logic/Application';
const visu = (name: string, hasInterface = false, startFor: string[] = []): VisuSummary =>
  ({ path: `${app}/${name}`, name, guid: name, elementCount: 1, hasInterface, startFor });

describe('formatVisuIndex start visualization', () => {
  it('marks the start visualization and stays quiet when it is valid', () => {
    const text = formatVisuIndex([visu('VIS_Main', false, ['TargetVisu', 'WebVisu']), visu('VIS_Row', true)],
      { [app]: { WebVisu: 'VIS_Main', TargetVisu: 'VIS_Main' } });
    expect(text).toContain('VIS_Main (1 element(s), start visualization for TargetVisu + WebVisu)');
    expect(text).not.toContain('has no start visualization');
  });

  it('warns about a missing, unknown or interface start visualization', () => {
    const text = formatVisuIndex([visu('VIS_Row', true, ['WebVisu'])],
      { [app]: { WebVisu: 'VIS_Row', TargetVisu: '' } });
    expect(text).toContain("WebVisu start visualization 'VIS_Row' has an interface (compile error)");
    expect(text).toContain('TargetVisu has no start visualization');
    expect(formatVisuIndex([visu('VIS_A')], { [app]: { WebVisu: 'VIS_Gone' } })).toContain("'VIS_Gone' does not exist");
  });
});

describe('formatCreateResult start note', () => {
  const base = { path: `${app}/VIS_Row`, dryRun: false, saved: true, interface: 'VAR_IN_OUT\r\n\tx : INT;\r\nEND_VAR\r\n', compileRecommended: true };
  it('explains a cleared start visualization', () => {
    const text = formatCreateResult({ ...base, startVisualization: { action: 'cleared', targets: ['TargetVisu', 'WebVisu'] } });
    expect(text).toContain('CODESYS made it the start visualization of TargetVisu + WebVisu; cleared');
    expect(text).toContain('set_start_visualization');
  });
  it('reports a start visualization set by CODESYS', () => {
    const text = formatCreateResult({ ...base, interface: '', startVisualization: { action: 'set_by_codesys', targets: ['WebVisu'] } });
    expect(text).toContain('CODESYS made it the start visualization of WebVisu (first visualization');
  });
});

describe('formatStartResult', () => {
  it('lists before -> after per client', () => {
    const text = formatStartResult({ visualization: `${app}/VIS_Main`, dryRun: false, saved: true, changes: [
      { target: 'WebVisu', before: '', after: 'VIS_Main' },
      { target: 'TargetVisu', before: 'VIS_Main', after: 'VIS_Main' },
    ] });
    expect(text).toContain("WebVisu: start visualization (none) -> 'VIS_Main'.");
    expect(text).toContain("TargetVisu: start visualization already 'VIS_Main'.");
    expect(text).toContain('Download the application');
  });
});

describe('set_start_visualization script', () => {
  it('refuses interfaces and writes through the object manager', () => {
    const sm = new ScriptManager(path.join(__dirname, '..', '..', 'src', 'scripts'));
    expect(sm.loadTemplate('set_start_visualization')).toContain('cannot be a start visualization');
    const utils = sm.loadTemplate('_visu_utils');
    expect(utils).toContain('GetObjectToModify(handle, guid)');
    expect(utils).toContain('om.SetObject(mo, False, None)');
  });
});
