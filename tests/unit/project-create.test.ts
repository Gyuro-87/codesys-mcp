import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { deviceProjectParams, formatDeviceProjectResult } from '../../src/project-create';
import { ScriptManager } from '../../src/script-manager';

const winX64 = { type: 4096, id: '0000 0004' };

describe('deviceProjectParams', () => {
  it('applies the defaults: Device, MainTask 20 ms, PLC_PRG, Standard library, newest version', () => {
    const { params, error } = deviceProjectParams({ device: winX64 });
    expect(error).toBeUndefined();
    expect(params).toEqual({
      DEVICE_NAME: 'Device', DEVICE_TYPE: '4096', DEVICE_ID: '0000 0004', DEVICE_VERSION: '',
      MAIN_TASK: 'true', CYCLE_MS: '20', PLC_PRG: 'true', STANDARD_LIBRARY: 'true',
    });
  });

  it('passes explicit values through', () => {
    const { params } = deviceProjectParams({
      device: { ...winX64, version: '3.5.20.50', name: 'PLC' },
      cycleMs: 10, plcPrg: false, standardLibrary: false,
    });
    expect(params).toMatchObject({ DEVICE_NAME: 'PLC', DEVICE_VERSION: '3.5.20.50', CYCLE_MS: '10', PLC_PRG: 'false', STANDARD_LIBRARY: 'false' });
  });

  it('rejects invalid names and a cycle time without a task', () => {
    expect(deviceProjectParams({ device: { ...winX64, name: '1Dev' } }).error).toContain('device.name');
    expect(deviceProjectParams({ device: winX64, cycleMs: 0 }).error).toContain('positive integer');
    expect(deviceProjectParams({ device: winX64, mainTask: false, cycleMs: 10 }).error).toContain('needs mainTask=true');
  });
});

describe('formatDeviceProjectResult', () => {
  it('summarises device, task, program and libraries', () => {
    const text = formatDeviceProjectResult({
      project: 'C:\P\Demo.project',
      device: { name: 'Device', type: 4096, id: '0000 0004', version: '3.5.20.50', version_was_default: true },
      application: 'Application', task: { name: 'MainTask', interval: 't#20ms', priority: '1' },
      plc_prg: true, libraries_added: ['Standard, * (System)'],
    });
    expect(text).toContain("Device: Device (type 4096, id '0000 0004', version 3.5.20.50, newest installed)");
    expect(text).toContain('Task: MainTask, cyclic t#20ms, priority 1');
    expect(text).toContain('PLC_PRG (ST program) assigned to MainTask');
    expect(text).toContain('Libraries added: Standard, * (System)');
  });
});

describe('create_project_device script', () => {
  it('names the failed step and cleans up', () => {
    const src = new ScriptManager(path.join(__dirname, '..', '..', 'src', 'scripts')).loadTemplate('create_project_device');
    expect(src).toContain("create_project failed at step '%s'");
    expect(src).toContain('project.close()');
    expect(src).not.toContain('APPLICATION_NAME');
    expect(src).toContain("task.interval = 't#%dms' % cycle_ms");
    expect(src).toContain("add_placeholder('Standard', 'Standard, * (System)')");
  });
});
