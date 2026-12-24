/**
 * Append-only audit log of online actions (dev/SPEC_ONLINE_SAFETY.md 3.5).
 *
 * One JSON object per line. `start` is written before the action; if that
 * fails, the action must not run. A `start` without `done` / `failed` /
 * `refused` means the outcome is unknown, until the same tool succeeds later
 * on the same target: then a `superseded` line with the old id closes it.
 * Lines are only ever appended. Nothing in here knows CODESYS.
 */
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';

export type AuditPhase = 'start' | 'done' | 'failed' | 'refused' | 'superseded';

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
  /** superseded: id of the later successful action. */
  supersededBy?: string;
}

/** Target keys that decide "the same target" for superseding (plus gatewayAddress when both lines have it). */
const TARGET_KEYS = ['project', 'device', 'deviceType', 'gateway', 'node', 'application', 'applicationGuid'];

export function sameAuditTarget(a: unknown, b: unknown): boolean {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  if (!TARGET_KEYS.every((k) => String(x[k] ?? '') === String(y[k] ?? ''))) return false;
  // gatewayAddress since 0.22.0: compared when both lines have it.
  const ga = x.gatewayAddress;
  const gb = y.gatewayAddress;
  return !ga || !gb || String(ga).toLowerCase() === String(gb).toLowerCase();
}

/** Variables of a write / force / release (parameters.items[].path, .paths, .all); null for other tools. */
function auditVariables(parameters: unknown): { all: boolean; paths: Set<string> } | null {
  if (!parameters || typeof parameters !== 'object') return null;
  const p = parameters as { items?: Array<{ path?: unknown }>; paths?: unknown[]; all?: unknown };
  if (!Array.isArray(p.items) && !Array.isArray(p.paths) && p.all === undefined) return null;
  const paths = new Set<string>();
  for (const i of p.items ?? []) if (typeof i?.path === 'string') paths.add(i.path.trim().toLowerCase());
  for (const x of p.paths ?? []) if (typeof x === 'string') paths.add(x.trim().toLowerCase());
  return { all: p.all === true, paths };
}

/**
 * Does a later successful action make an unfinished one obsolete? Write,
 * force and release only when the new one touches every variable of the old
 * one (a release with all: true covers every earlier release); download and
 * start / stop always (same tool and target are checked by the caller).
 */
export function supersedes(tool: string, oldParameters: unknown, newParameters: unknown): boolean {
  if (!['write_variable', 'force_variable', 'release_force'].includes(tool)) return true;
  const o = auditVariables(oldParameters);
  const n = auditVariables(newParameters);
  if (!o || !n) return false;
  if (tool === 'release_force' && n.all) return true;
  if (o.all || o.paths.size === 0) return false;
  for (const x of o.paths) if (!n.paths.has(x)) return false;
  return true;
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
   * After a successful action: closes every unfinished action of the same
   * tool on the same target that it makes obsolete (`supersedes`) with a
   * `superseded` line (the old lines stay as they are). Returns the closed ids; errors are swallowed (best effort).
   */
  supersede(doneId: string, a: AuditAction): string[] {
    const closed: string[] = [];
    for (const e of unfinishedActions(this.file)) {
      if (e.id === doneId || e.tool !== a.tool || !sameAuditTarget(e.target, a.target)) continue;
      if (!supersedes(a.tool, e.parameters, a.parameters)) continue;
      try {
        this.append({
          time: isoWithOffset(this.now()), phase: 'superseded', id: e.id, tool: e.tool, target: e.target,
          parameters: e.parameters, trusted: e.trusted, serverVersion: this.serverVersion, supersededBy: doneId,
        });
        closed.push(e.id);
      } catch {
        break;
      }
    }
    return closed;
  }

  /**
   * Writes the closing line. Returns an error text instead of throwing: the
   * action has run already, the caller reports the failure.
   */
  finish(id: string, a: AuditAction, phase: Exclude<AuditPhase, 'start' | 'superseded'>, after?: unknown, error?: string): string | null {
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

/** `start` lines without a closing line (done / failed / refused / superseded): outcome unknown, oldest first. */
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
