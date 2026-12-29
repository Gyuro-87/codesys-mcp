/**
 * write_variable, force_variable, release_force, list_forced_variables (0.20.0).
 * Validation and payload on the TS side, formatting of the RESULT_JSON of
 * src/scripts/online_values.py. Behaviour: dev/SPEC_ONLINE_SAFETY.md 2.2.
 */

export const MAX_ONLINE_ITEMS = 50;

export interface ValueSpec {
  variablePath: string;
  value: string;
}

export type OnlinePayload =
  | { action: 'write' | 'force'; items: Array<{ path: string; value: string }> }
  | { action: 'release'; paths: string[]; all: boolean; restore: boolean }
  | { action: 'list' };

const SPECIAL_VALUES = ['<unforce>', '<unforce and restore>'];

/** C0 control characters (line breaks, tab, NUL, ...) and DEL. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function controlName(s: string): string {
  const c = s.match(CONTROL_CHARS)![0].charCodeAt(0);
  return c === 10 || c === 13 ? 'a line break' : `a control character (0x${c.toString(16).padStart(2, '0')})`;
}

function checkPath(p: string): string {
  const path = p.trim();
  if (!path) throw new Error('Empty variable path.');
  if (CONTROL_CHARS.test(path)) throw new Error(`Variable path ${JSON.stringify(path)} contains ${controlName(path)}.`);
  if (/^application\./i.test(path)) {
    throw new Error(`'${path}': leave out the 'Application.' prefix ('PLC_PRG.x', 'GVL.x').`);
  }
  return path;
}

function checkDuplicates(paths: string[]): void {
  const seen = new Set<string>();
  for (const p of paths) {
    const k = p.toLowerCase();
    if (seen.has(k)) throw new Error(`'${p}' is given twice.`);
    seen.add(k);
  }
}

/** Items of write_variable / force_variable: single form or `values`, not both. */
export function valueItems(args: { variablePath?: string; value?: string; values?: ValueSpec[] }): Array<{ path: string; value: string }> {
  const single = args.variablePath !== undefined || args.value !== undefined;
  if (single && args.values) throw new Error('Give either variablePath + value or values, not both.');
  let specs: ValueSpec[];
  if (args.values) {
    specs = args.values;
  } else {
    if (args.variablePath === undefined || args.value === undefined) {
      throw new Error('Give variablePath and value, or values.');
    }
    specs = [{ variablePath: args.variablePath, value: args.value }];
  }
  if (specs.length === 0) throw new Error('No variables given.');
  if (specs.length > MAX_ONLINE_ITEMS) throw new Error(`At most ${MAX_ONLINE_ITEMS} variables per call.`);
  const items = specs.map((s) => {
    const path = checkPath(s.variablePath);
    const value = s.value.trim();
    if (CONTROL_CHARS.test(value)) throw new Error(`The value for '${path}' contains ${controlName(value)}; nothing was changed.`);
    if (!value) throw new Error(`Empty value for '${path}' (an empty prepared value would clear it instead of writing).`);
    if (SPECIAL_VALUES.includes(value.toLowerCase())) throw new Error(`'${value}' is not a value; use release_force.`);
    return { path, value };
  });
  checkDuplicates(items.map((i) => i.path));
  return items;
}

export function releasePayload(args: { variablePaths?: string[]; all?: boolean; restore?: boolean }): OnlinePayload {
  const all = args.all === true;
  const paths = (args.variablePaths ?? []).map(checkPath);
  if (all === (paths.length > 0)) throw new Error('Give either variablePaths or all: true.');
  if (paths.length > MAX_ONLINE_ITEMS) throw new Error(`At most ${MAX_ONLINE_ITEMS} variables per call.`);
  checkDuplicates(paths);
  return { action: 'release', paths, all, restore: args.restore === true };
}

export function encodeOnlinePayload(payload: OnlinePayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

// ─── results ──────────────────────────────────────────────────────────────

export interface ValueRow {
  path: string;
  old: string | null;
  requested?: string;
  readBack?: string | null;
  matches?: boolean;
}

export interface OnlineResult {
  action: 'write' | 'force' | 'release' | 'list';
  application?: string;
  restore?: boolean;
  items?: ValueRow[];
  forcedBefore?: string[];
  forcedAfter?: string[];
  notes?: string[];
  warnings?: string[];
  errors?: string[];
  forced?: Array<{ path: string; value: string | null; error: string | null }>;
  prepared?: Array<{ path: string; value: string }>;
}

const VERB: Record<string, string> = { write: 'Written', force: 'Forced', release: 'Released' };

function show(v: string | null | undefined): string {
  return v === null || v === undefined ? '?' : v;
}

function forcedLine(list: string[] | undefined): string {
  const l = list ?? [];
  return `Forced variables now: ${l.length}${l.length ? ` (${l.join(', ')})` : ''}`;
}

export function formatOnlineResult(r: OnlineResult): { text: string; isError: boolean } {
  const lines: string[] = [];
  if (r.action === 'list') {
    const forced = r.forced ?? [];
    lines.push(`Forced variables: ${forced.length}${r.application ? ` (application ${r.application})` : ''}`);
    for (const f of forced) lines.push(`  ${f.path} = ${f.value ?? `? (${f.error ?? 'unreadable'})`}`);
    const prepared = r.prepared ?? [];
    if (prepared.length) {
      lines.push(`Prepared values (not committed; write_variable / force_variable refuse while they exist): ${prepared.length}`);
      for (const p of prepared) lines.push(`  ${p.path} := ${p.value}`);
    }
    return { text: lines.join('\n'), isError: false };
  }
  const errors = r.errors ?? [];
  const items = r.items ?? [];
  const verb = VERB[r.action] + (r.action === 'release' ? (r.restore ? ' (restore)' : ' (no restore)') : '');
  lines.push(`${errors.length ? 'ERROR: ' : ''}${verb}: ${items.length} variable(s).`);
  for (const i of items) {
    const parts = [`  ${i.path}: ${show(i.old)}`];
    if (i.requested !== undefined) parts.push(` -> ${i.requested}`);
    parts.push(`, reads ${show(i.readBack)}`);
    if (i.matches === false) parts.push(r.action === 'write' ? ' (differs)' : ' (DIFFERS)');
    lines.push(parts.join(''));
  }
  for (const n of r.notes ?? []) lines.push(`Note: ${n}`);
  for (const w of r.warnings ?? []) lines.push(`WARNING: ${w}`);
  for (const e of errors) lines.push(`ERROR: ${e}`);
  lines.push(forcedLine(r.forcedAfter));
  return { text: lines.join('\n'), isError: errors.length > 0 };
}

/** One-line reason of a failed script (its SCRIPT_ERROR line), else null. */
/** The APP_ERROR line of _app_select.py (application refused before anything was done), or null. */
export function appRefusal(output: string): string | null {
  return /^APP_ERROR: (.+)$/m.exec(output)?.[1]?.trim() ?? null;
}

export function scriptErrorReason(output: string): string | null {
  return output.match(/SCRIPT_ERROR: (.+)$/m)?.[1]?.trim() ?? null;
}

/** "<label>: N (a; b)" lines printed by the disconnect / download / state scripts (ov_print_forced). */
export function forcedFromOutput(output: string, label: string): string[] | null {
  const m = output.match(new RegExp(`^${label}: (\\d+)(?: \\((.*)\\))?$`, 'm'));
  if (!m) return null;
  return m[2] ? m[2].split('; ').filter(Boolean) : [];
}
