/**
 * CODESYS installation and profile discovery.
 *
 * Sources, in order:
 *   1. Windows uninstall registry entries (HKLM, 64- and 32-bit views) whose
 *      data mentions CODESYS - covers installs on any drive or custom folder.
 *   2. A scan of every existing drive: `<X>:\`, `<X>:\Program Files`,
 *      `<X>:\Program Files (x86)` for folders whose name contains "codesys".
 *
 * A profile is a `<install>\CODESYS\Profiles\<name>.profile.xml` file; the
 * file name without `.profile.xml` is what CODESYS expects in `--profile=`.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';

export interface CodesysInstall {
  /** Install root, e.g. `D:\Program Files\CODESYS 3.5.20.50` */
  root: string;
  /** Full path of `CODESYS\Common\CODESYS.exe` */
  exe: string;
  /** Profile names, newest first */
  profiles: string[];
  source: 'registry' | 'scan';
}

export interface ResolvedCodesys {
  codesysPath: string;
  profileName: string;
  /** Human-readable notes about how the values were chosen (stderr) */
  notes: string[];
  /** Problems that will most likely make the launch fail (stderr) */
  warnings: string[];
}

const PROFILE_SUFFIX = '.profile.xml';

/** Numeric sort key of a profile name such as "CODESYS V3.5 SP20 Patch 5". */
export function profileVersionKey(name: string): number[] {
  const m = /V(\d+)\.(\d+)(?:\.(\d+))?(?:\s*SP\s*(\d+))?(?:\s*Patch\s*(\d+))?/i.exec(name);
  if (!m) return [-1];
  return [1, ...m.slice(1).map((x) => (x === undefined ? 0 : parseInt(x, 10)))];
}

function compareKeys(a: number[], b: number[]): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Sort profile names newest first (unparseable names last, alphabetically). */
export function sortProfilesNewestFirst(names: string[]): string[] {
  return [...names].sort((a, b) => compareKeys(profileVersionKey(b), profileVersionKey(a)) || a.localeCompare(b));
}

/** `...\CODESYS\Common\CODESYS.exe` -> `...\CODESYS\Profiles` */
export function profilesDirForExe(exe: string): string {
  return path.join(path.dirname(path.dirname(exe)), 'Profiles');
}

/** Profile names available for a given CODESYS.exe, newest first. */
export function listProfilesForExe(exe: string): string[] {
  try {
    const names = fs
      .readdirSync(profilesDirForExe(exe))
      .filter((f) => f.toLowerCase().endsWith(PROFILE_SUFFIX))
      .map((f) => f.slice(0, -PROFILE_SUFFIX.length));
    return sortProfilesNewestFirst(names);
  } catch {
    return [];
  }
}

/** Return the CODESYS.exe below a candidate folder (install root or its CODESYS subfolder). */
function exeBelow(dir: string): string | null {
  for (const rel of [['CODESYS', 'Common', 'CODESYS.exe'], ['Common', 'CODESYS.exe']]) {
    const p = path.join(dir, ...rel);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      // not here
    }
  }
  return null;
}

function rootOfExe(exe: string): string {
  // <root>\CODESYS\Common\CODESYS.exe
  return path.dirname(path.dirname(path.dirname(exe)));
}

/** Folder candidates from the uninstall registry (empty when `reg` fails). */
export function registryCandidates(): string[] {
  const keys = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  const out: string[] = [];
  for (const key of keys) {
    let text = '';
    try {
      text = execFileSync('reg', ['query', key, '/s', '/f', 'CODESYS', '/d'], {
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      continue;
    }
    out.push(...parseRegQueryPaths(text));
  }
  return out;
}

/** Extract drive-letter paths from `reg query` output (REG_SZ / REG_EXPAND_SZ data). */
export function parseRegQueryPaths(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s+\S.*?\s+REG_(?:EXPAND_)?SZ\s+(.*)$/.exec(line);
    if (!m) continue;
    // DisplayIcon looks like `"C:\...\x.exe",0`: drop the icon index, then the quotes.
    let val = m[1].trim().replace(/,\s*-?\d+$/, '').replace(/^"|"$/g, '');
    if (!/^[A-Za-z]:\\/.test(val)) continue;
    // DisplayIcon / UninstallString can point at a file; use its folder.
    if (/\.(exe|ico|dll)$/i.test(val)) val = path.dirname(val);
    out.push(val.replace(/[\\/]+$/, ''));
  }
  return out;
}

/** Existing drive roots C:..Z: */
export function driveRoots(): string[] {
  const roots: string[] = [];
  for (let c = 'C'.charCodeAt(0); c <= 'Z'.charCodeAt(0); c++) {
    const root = `${String.fromCharCode(c)}:\\`;
    try {
      fs.accessSync(root);
      roots.push(root);
    } catch {
      // no such drive
    }
  }
  return roots;
}

/** Folder candidates from scanning all drives. */
export function scanCandidates(roots: string[] = driveRoots()): string[] {
  const out: string[] = [];
  for (const root of roots) {
    for (const base of [root, path.join(root, 'Program Files'), path.join(root, 'Program Files (x86)')]) {
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(base);
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.toLowerCase().includes('codesys')) out.push(path.join(base, e));
      }
    }
  }
  return out;
}

/** Build the de-duplicated installation list, newest profile first. */
export function detectInstallations(opts?: { registry?: string[]; scan?: string[] }): CodesysInstall[] {
  const byExe = new Map<string, CodesysInstall>();
  const add = (dirs: string[], source: CodesysInstall['source']) => {
    for (const dir of dirs) {
      const exe = exeBelow(dir);
      if (!exe) continue;
      const k = path.normalize(exe).toLowerCase();
      if (byExe.has(k)) continue;
      byExe.set(k, { root: rootOfExe(exe), exe, profiles: listProfilesForExe(exe), source });
    }
  };
  add(opts?.registry ?? registryCandidates(), 'registry');
  add(opts?.scan ?? scanCandidates(), 'scan');
  return [...byExe.values()].sort(
    (a, b) =>
      compareKeys(profileVersionKey(b.profiles[0] ?? ''), profileVersionKey(a.profiles[0] ?? '')) ||
      a.exe.localeCompare(b.exe)
  );
}

/**
 * Resolve the exe and profile to use.
 *
 * - Explicit values (CLI or env) always win and are never replaced; they are
 *   only checked and warned about.
 * - Missing exe: the installation that owns the requested profile, else the
 *   newest detected installation.
 * - Missing profile: the newest profile in the chosen exe's Profiles folder.
 */
export function resolveCodesys(
  requested: { codesysPath?: string; profileName?: string },
  detect: () => CodesysInstall[] = () => detectInstallations()
): ResolvedCodesys {
  const notes: string[] = [];
  const warnings: string[] = [];
  let exe = requested.codesysPath?.trim() || '';
  let profile = requested.profileName?.trim() || '';

  if (!exe) {
    const installs = detect();
    const owner = profile
      ? installs.find((i) => i.profiles.some((p) => p.toLowerCase() === profile.toLowerCase()))
      : undefined;
    const pick = owner ?? installs[0];
    if (!pick) {
      warnings.push('No CODESYS installation found. Pass --codesys-path (see --detect).');
    } else {
      exe = pick.exe;
      notes.push(
        `CODESYS path auto-detected (${pick.source}): ${exe}` +
          (installs.length > 1 ? ` [${installs.length} installations found; pin one with --codesys-path]` : '')
      );
      if (profile && !owner) {
        warnings.push(`No detected installation has profile "${profile}"; using the newest installation.`);
      }
    }
  } else if (!fs.existsSync(exe)) {
    warnings.push(`CODESYS executable not found: ${exe}`);
  }

  const available = exe ? listProfilesForExe(exe) : [];
  if (!profile) {
    if (available.length > 0) {
      profile = available[0];
      notes.push(
        `CODESYS profile auto-selected from ${profilesDirForExe(exe)}: ${profile}` +
          (available.length > 1 ? ` [also: ${available.slice(1).join(', ')}]` : '')
      );
    } else {
      warnings.push(
        `No profile found${exe ? ` in ${profilesDirForExe(exe)}` : ''}. Pass --codesys-profile.`
      );
    }
  } else if (available.length > 0 && !available.some((p) => p.toLowerCase() === profile.toLowerCase())) {
    warnings.push(
      `Profile "${profile}" is not in ${profilesDirForExe(exe)} (available: ${available.join(', ')}).`
    );
  }

  return { codesysPath: exe, profileName: profile, notes, warnings };
}

/** Text report for `--detect`, including ready-to-paste MCP args. */
export function formatDetectReport(installs: CodesysInstall[]): string {
  const lines: string[] = ['Scanning for CODESYS installations (registry + all drives)...', ''];
  for (const i of installs) {
    lines.push(`  [OK] ${i.root}   (${i.source})`);
    lines.push(`        Exe:      ${i.exe}`);
    lines.push(`        Profiles: ${i.profiles.length ? i.profiles.join(', ') : '(none found)'}`);
    if (i.profiles.length) {
      lines.push(
        `        Args:     "--codesys-path", ${JSON.stringify(i.exe)}, "--codesys-profile", ${JSON.stringify(i.profiles[0])}`
      );
    }
    lines.push('');
  }
  lines.push(`Found ${installs.length} CODESYS installation(s).`);
  if (installs.length) {
    lines.push('Without --codesys-path / --codesys-profile the server uses the first one listed and its newest profile.');
  }
  return lines.join('\n') + '\n';
}
