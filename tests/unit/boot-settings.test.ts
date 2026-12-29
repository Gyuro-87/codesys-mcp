/**
 * 0.24.0 (E6, finding F2): download_to_device createBootApplication=false is
 * refused when CODESYS creates the boot application itself (application
 * setting), instead of reporting "not created" while one was made.
 */
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { describe, it, expect } from 'vitest';

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'scripts', 'download_to_device.py'), 'utf8');
const fn = SRC.slice(SRC.indexOf('def _no_boot_refusal('), SRC.indexOf('\ndef _app_state('));
const python = ['python', 'python3'].find((p) => spawnSync(p, ['--version']).status === 0);

function refusal(mode: string, onDownload: string, onChange: string): string {
  const r = spawnSync(python!, ['-I', '-c', `unicode = str\n${fn}\nprint(_no_boot_refusal('${mode}', ${onDownload}, ${onChange}))`], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

describe.skipIf(!python)('createBootApplication=false (0.24.0, E6/F2)', () => {
  it('refused when the setting makes CODESYS create one (default: on download)', () => {
    expect(refusal('full', 'True', 'False')).toContain("'Implicit boot application on download'");
    expect(refusal('auto', 'True', 'False')).toContain('cannot be kept: in mode auto');
    expect(refusal('online_change', 'False', 'True')).toContain("'Implicit boot application on online change'");
  });

  it('allowed when no implicit boot application applies to the mode', () => {
    expect(refusal('online_change', 'True', 'False')).toBe('None');
    expect(refusal('full', 'False', 'True')).toBe('None');
    expect(refusal('auto', 'False', 'False')).toBe('None');
  });

  it('an unreadable setting counts as on (never claim "not created" without knowing)', () => {
    expect(refusal('full', 'None', 'None')).toContain('(setting not readable)');
  });
});
