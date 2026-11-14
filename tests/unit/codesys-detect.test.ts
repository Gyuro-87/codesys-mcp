import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  sortProfilesNewestFirst,
  parseRegQueryPaths,
  detectInstallations,
  resolveCodesys,
  listProfilesForExe,
  formatDetectReport,
} from '../../src/codesys-detect';

let tmp: string;
let instA: string; // older install, one profile
let instB: string; // newer install, two profiles
const exeOf = (root: string) => path.join(root, 'CODESYS', 'Common', 'CODESYS.exe');

function makeInstall(root: string, profiles: string[]) {
  fs.mkdirSync(path.join(root, 'CODESYS', 'Common'), { recursive: true });
  fs.mkdirSync(path.join(root, 'CODESYS', 'Profiles'), { recursive: true });
  fs.writeFileSync(exeOf(root), '');
  for (const p of profiles) fs.writeFileSync(path.join(root, 'CODESYS', 'Profiles', `${p}.profile.xml`), '<x/>');
  fs.writeFileSync(path.join(root, 'CODESYS', 'Profiles', 'GLOBAL.dependencies'), '');
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-detect-'));
  instA = path.join(tmp, 'CODESYS 3.5.16.10');
  instB = path.join(tmp, 'Custom Folder', 'CODESYS 3.5.20.50');
  makeInstall(instA, ['CODESYS V3.5 SP16 Patch 1']);
  makeInstall(instB, ['CODESYS V3.5 SP20 Patch 3', 'CODESYS V3.5 SP20 Patch 5']);
});

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('profile ordering', () => {
  it('sorts by version, newest first, numerically', () => {
    expect(
      sortProfilesNewestFirst(['CODESYS V3.5 SP9 Patch 2', 'CODESYS V3.5 SP20 Patch 5', 'Other', 'CODESYS V3.5 SP20', 'CODESYS V3.5 SP20 Patch 10'])
    ).toEqual(['CODESYS V3.5 SP20 Patch 10', 'CODESYS V3.5 SP20 Patch 5', 'CODESYS V3.5 SP20', 'CODESYS V3.5 SP9 Patch 2', 'Other']);
  });

  it('lists profiles from the Profiles folder next to Common', () => {
    expect(listProfilesForExe(exeOf(instB))).toEqual(['CODESYS V3.5 SP20 Patch 5', 'CODESYS V3.5 SP20 Patch 3']);
  });
});

describe('registry parsing', () => {
  it('extracts folders from reg query output', () => {
    const out = [
      'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{X}',
      '    InstallLocation    REG_SZ    D:\\Program Files\\CODESYS 3.5.20.50\\',
      '    DisplayName    REG_SZ    CODESYS 64 3.5.20.50',
      '    DisplayIcon    REG_SZ    "E:\\Tools\\CODESYS 3.5.19.0\\CODESYS\\Common\\CODESYS.exe",0',
      'End of search: 3 match(es) found.',
    ].join('\r\n');
    expect(parseRegQueryPaths(out)).toEqual([
      'D:\\Program Files\\CODESYS 3.5.20.50',
      'E:\\Tools\\CODESYS 3.5.19.0\\CODESYS\\Common',
    ]);
  });
});

describe('detectInstallations', () => {
  it('finds installs from both sources, de-duplicates, newest first', () => {
    const list = detectInstallations({ registry: [instB, path.join(tmp, 'missing')], scan: [instA, instB] });
    expect(list.map((i) => i.exe)).toEqual([exeOf(instB), exeOf(instA)]);
    expect(list[0].source).toBe('registry');
    expect(list[1].source).toBe('scan');
    expect(formatDetectReport(list)).toContain('Found 2 CODESYS installation(s).');
  });
});

describe('resolveCodesys', () => {
  const detect = () => detectInstallations({ registry: [], scan: [instA, instB] });

  it('keeps explicit path and profile unchanged', () => {
    const r = resolveCodesys({ codesysPath: exeOf(instB), profileName: 'CODESYS V3.5 SP20 Patch 3' }, detect);
    expect(r.codesysPath).toBe(exeOf(instB));
    expect(r.profileName).toBe('CODESYS V3.5 SP20 Patch 3');
    expect(r.warnings).toEqual([]);
  });

  it('derives the newest profile from an explicit path', () => {
    const r = resolveCodesys({ codesysPath: exeOf(instA) }, detect);
    expect(r.profileName).toBe('CODESYS V3.5 SP16 Patch 1');
    expect(r.warnings).toEqual([]);
  });

  it('picks the installation that owns an explicit profile', () => {
    const r = resolveCodesys({ profileName: 'CODESYS V3.5 SP16 Patch 1' }, detect);
    expect(r.codesysPath).toBe(exeOf(instA));
  });

  it('auto-selects the newest install and profile when nothing is given', () => {
    const r = resolveCodesys({}, detect);
    expect(r.codesysPath).toBe(exeOf(instB));
    expect(r.profileName).toBe('CODESYS V3.5 SP20 Patch 5');
  });

  it('warns but keeps a profile missing from the install', () => {
    const r = resolveCodesys({ codesysPath: exeOf(instA), profileName: 'CODESYS V3.5 SP21' }, detect);
    expect(r.profileName).toBe('CODESYS V3.5 SP21');
    expect(r.warnings.join()).toContain('not in');
  });

  it('reports when nothing can be found', () => {
    const r = resolveCodesys({}, () => []);
    expect(r.codesysPath).toBe('');
    expect(r.profileName).toBe('');
    expect(r.warnings.length).toBeGreaterThan(0);
  });
});
