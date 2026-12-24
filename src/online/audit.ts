/**
 * Append-only audit log of online actions (dev/SPEC_ONLINE_SAFETY.md 3.5).
 *
 * One JSON object per line. `start` is written before the action; if that
 * fails, the action must not run. A `start` without `done` / `failed` /
 * `refused` means the outcome is unknown. Nothing in here knows CODESYS.
 */
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';

export type AuditPhase = 'start' | 'done' | 'failed' | 'refused';

export interface AuditEntry {
  time: string;
  phase: AuditPhase;
  id: string;
  tool: string;
  target: unknown;
  parameters: unknown;
  before?: unknown;
  after?: unknown;
  trusted: boolean;
  serverVersion: string;
  error?: string;
}

/** ISO 8601 local time with offset, e.g. 2026-12-24T17:05:03.120+01:00. */
export function isoWithOffset(d: Date): string {
  const pad = (n: number, w = 2) => String(Math.abs(n)).padStart(w, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:` +
    `${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}${sign}${pad(Math.trunc(off / 60))}:${pad(off % 60)}`;
}

/** `<projectDir>/<projectName>.online-audit.jsonl` */
export function auditPathFor(projectFile: string): string {
  const dir = path.dirname(projectFile);
  const name = path.basename(projectFile).replace(/\.[^.]+$/, '');
  return path.join(dir, `${name}.online-audit.jsonl`);
}

export interface AuditAction {
  tool: string;
  target: unknown;
  parameters: unknown;
  before?: unknown;
  trusted: boolean;
}

export class AuditLog {
  constructor(
    readonly file: string,
    private readonly serverVersion: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private append(entry: AuditEntry): void {
    // appendFileSync: the line is on disk before the action starts.
    fs.appendFileSync(this.file, JSON.stringify(entry) + '\n', { encoding: 'utf8', flag: 'a' });
  }

  /** Writes the `start` line and returns the id; throws when it cannot be written. */
  start(a: AuditAction): string {
    const id = randomUUID();
    this.append({
      time: isoWithOffset(this.now()), phase: 'start', id, tool: a.tool, target: a.target,
      parameters: a.parameters, before: a.before, trusted: a.trusted, serverVersion: this.serverVersion,
    });
    return id;
  }

  /**
   * Writes the closing line. Returns an error text instead of throwing: the
   * action has run already, the caller reports the failure.
   */
  finish(id: string, a: AuditAction, phase: Exclude<AuditPhase, 'start'>, after?: unknown, error?: string): string | null {
    try {
      this.append({
        time: isoWithOffset(this.now()), phase, id, tool: a.tool, target: a.target, parameters: a.parameters,
        after, trusted: a.trusted, serverVersion: this.serverVersion, ...(error ? { error } : {}),
      });
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
}

/** `start` lines without a closing line (outcome unknown), oldest first. */
export function unfinishedActions(file: string): AuditEntry[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const open = new Map<string, AuditEntry>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let e: AuditEntry;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.phase === 'start') open.set(e.id, e);
    else open.delete(e.id);
  }
  return [...open.values()];
}
