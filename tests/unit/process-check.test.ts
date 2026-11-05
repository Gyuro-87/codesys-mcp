import { describe, it, expect } from 'vitest';
import {
  parseTasklistImageName,
  classifyIdentity,
  checkPidIdentity,
} from '../../src/process-check';

const EXE = 'C:\\Program Files\\CODESYS 3.5.20.50\\CODESYS\\Common\\CODESYS.exe';

describe('parseTasklistImageName', () => {
  it('returns the image name of the matching row', () => {
    const out = '\r\n"CODESYS.exe","23656","Console","1","512 000 K"\r\n';
    expect(parseTasklistImageName(out, 23656)).toBe('CODESYS.exe');
  });

  it('returns null for the localized "no tasks" info line', () => {
    expect(parseTasklistImageName('INFO: No tasks are running which match the specified criteria.\r\n', 9772)).toBeNull();
    expect(parseTasklistImageName('INFORMÁCIÓ: Nincs a megadott feltételeknek megfelelő futó feladat.\r\n', 9772)).toBeNull();
  });

  it('ignores rows of other PIDs', () => {
    const out = '"Code.exe","97720","Console","1","100 K"\r\n';
    expect(parseTasklistImageName(out, 9772)).toBeNull();
  });
});

describe('classifyIdentity', () => {
  it('dead process', () => {
    expect(classifyIdentity(false, undefined, EXE)).toBe('dead');
  });
  it('matching exe, case-insensitive', () => {
    expect(classifyIdentity(true, 'codesys.EXE', EXE)).toBe('match');
  });
  it('reused PID owned by another program', () => {
    expect(classifyIdentity(true, 'Code.exe', EXE)).toBe('mismatch');
    expect(classifyIdentity(true, 'copilot-runtime.exe', EXE)).toBe('mismatch');
  });
  it('tasklist failed', () => {
    expect(classifyIdentity(true, undefined, EXE)).toBe('unknown');
  });
  it('process exited between the checks', () => {
    expect(classifyIdentity(true, null, EXE)).toBe('dead');
  });
});

describe('checkPidIdentity (live)', () => {
  it('own node process is not CODESYS', () => {
    const expected = process.platform === 'win32' ? 'mismatch' : 'match';
    expect(checkPidIdentity(process.pid, EXE)).toBe(expected);
  });
  it('own node process matches its own exe name', () => {
    expect(checkPidIdentity(process.pid, process.execPath)).toBe('match');
  });
});
