/**
 * PID identity check. On Windows a PID is reused quickly, so
 * `process.kill(pid, 0)` alone cannot tell a live CODESYS from an unrelated
 * process that inherited the number (seen in practice: copilot-runtime,
 * VS Code). Before adopting, health-checking or killing a recorded PID we
 * also compare the process image name with the configured CODESYS exe.
 */

import * as path from 'path';
import { execFile, execFileSync } from 'child_process';

/**
 * match    - alive and the image name is the expected exe
 * mismatch - alive, but another program owns the PID (PID reuse)
 * dead     - no such process
 * unknown  - alive, but the image name could not be determined
 */
export type PidIdentity = 'match' | 'mismatch' | 'dead' | 'unknown';

const TASKLIST_TIMEOUT_MS = 5_000;

function tasklistArgs(pid: number): string[] {
  return ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'];
}

/**
 * Extract the image name for `pid` from `tasklist /FO CSV /NH` output.
 * Returns null when no row belongs to that PID (the "no tasks" info line is
 * localized, so it is recognized by the absence of a matching CSV row).
 */
export function parseTasklistImageName(output: string, pid: number): string | null {
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('"')) continue;
    const fields = line.match(/"([^"]*)"/g);
    if (!fields || fields.length < 2) continue;
    const name = fields[0].slice(1, -1);
    const pidField = fields[1].slice(1, -1);
    if (Number(pidField) === pid) return name;
  }
  return null;
}

/** Classify a liveness + tasklist result. Pure; exported for tests. */
export function classifyIdentity(
  alive: boolean,
  imageName: string | null | undefined,
  expectedExe: string,
): PidIdentity {
  if (!alive) return 'dead';
  if (imageName === undefined) return 'unknown';
  if (imageName === null) return 'dead'; // exited between the two checks
  return imageName.toLowerCase() === path.win32.basename(expectedExe).toLowerCase()
    ? 'match'
    : 'mismatch';
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Synchronous identity check (used in rare paths: adoption, shutdown). */
export function checkPidIdentity(pid: number, expectedExe: string): PidIdentity {
  const alive = isAlive(pid);
  if (!alive || process.platform !== 'win32') {
    return alive ? 'match' : 'dead';
  }
  let image: string | null | undefined;
  try {
    const out = execFileSync('tasklist', tasklistArgs(pid), {
      encoding: 'utf8',
      timeout: TASKLIST_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    image = parseTasklistImageName(out, pid);
  } catch {
    image = undefined;
  }
  return classifyIdentity(alive, image, expectedExe);
}

/** Asynchronous identity check (used by the periodic health monitor). */
export function checkPidIdentityAsync(pid: number, expectedExe: string): Promise<PidIdentity> {
  const alive = isAlive(pid);
  if (!alive || process.platform !== 'win32') {
    return Promise.resolve(alive ? 'match' : 'dead');
  }
  return new Promise((resolve) => {
    execFile(
      'tasklist',
      tasklistArgs(pid),
      { encoding: 'utf8', timeout: TASKLIST_TIMEOUT_MS, windowsHide: true },
      (err, stdout) => {
        const image = err ? undefined : parseTasklistImageName(stdout, pid);
        resolve(classifyIdentity(alive, image, expectedExe));
      },
    );
  });
}
