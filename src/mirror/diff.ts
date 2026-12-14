/**
 * Compares two source mirrors (folder or live export): added, removed,
 * renamed and changed objects, with line diffs for text and key-level diffs
 * for JSON files.
 */

import { MirrorObject, MirrorSnapshot, resolveScope, scopeMatcher } from './format';
import { cutLines, unifiedHunks } from './line-diff';

export interface FileDiff {
  file: string;
  lines: string[];
}

export interface ObjectDiff {
  status: 'added' | 'removed' | 'changed' | 'renamed';
  path: string;
  /** Old path of a renamed or moved object. */
  oldPath?: string;
  kind: string;
  oldKind?: string;
  diffs: FileDiff[];
}

export interface MirrorDiff {
  objects: ObjectDiff[];
  unchanged: number;
}

const MAX_VALUE = 160;

function show(v: unknown): string {
  const s = JSON.stringify(v) ?? 'undefined';
  return s.length > MAX_VALUE ? `${s.slice(0, MAX_VALUE)}...` : s;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Field that identifies the entries of an object array; null = compare by index. */
function keyField(list: unknown[]): string | null {
  for (const key of ['uid', 'id', 'name']) {
    const values = list.map((x) => (isObj(x) ? x[key] : undefined));
    if (values.every((v) => typeof v === 'string' || typeof v === 'number') && new Set(values).size === list.length) return key;
  }
  return null;
}

function label(item: unknown, key: string): string {
  const o = item as Record<string, unknown>;
  return String(typeof o.name === 'string' && o.name ? o.name : o[key]);
}

/** Key-level difference of two JSON values as readable lines. */
export function diffJson(a: unknown, b: unknown, at = ''): string[] {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  const where = at || '(root)';
  if (isObj(a) && isObj(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    return keys.flatMap((k) => {
      const p = at ? `${at}.${k}` : k;
      if (!(k in a)) return [`${p}: added ${show(b[k])}`];
      if (!(k in b)) return [`${p}: removed ${show(a[k])}`];
      return diffJson(a[k], b[k], p);
    });
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    // Both sides together, so that one key fits old and new entries.
    const ka = keyField(a);
    const key = a.length === 0 ? keyField(b) : b.length === 0 || keyField(b) === ka ? ka : null;
    if (key) {
      const get = (x: unknown): unknown => (x as Record<string, unknown>)[key];
      const mapB = new Map(b.map((x) => [get(x), x]));
      const inA = new Set(a.map(get));
      const out: string[] = [];
      for (const x of a) {
        const y = mapB.get(get(x));
        if (y === undefined) { out.push(`${at}[${label(x, key)}]: removed ${show(x)}`); continue; }
        // The position index shifts with every insert; the order is compared below.
        const drop = (v: unknown): unknown => {
          const { index: _index, ...rest } = v as Record<string, unknown>;
          return rest;
        };
        const ix = key === 'uid';
        out.push(...diffJson(ix ? drop(x) : x, ix ? drop(y) : y, `${at}[${label(x, key)}]`));
      }
      for (const y of b) if (!inA.has(get(y))) out.push(`${at}[${label(y, key)}]: added ${show(y)}`);
      const orderA = a.map(get).filter((k) => mapB.has(k));
      const orderB = b.map(get).filter((k) => inA.has(k));
      if (orderA.some((k, i) => k !== orderB[i])) {
        out.push(`${where}: order changed: ${b.map((y) => label(y, key)).join(', ')}`);
      }
      return out;
    }
    const out: string[] = [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const p = `${at}[${i}]`;
      if (i >= a.length) out.push(`${p}: added ${show(b[i])}`);
      else if (i >= b.length) out.push(`${p}: removed ${show(a[i])}`);
      else out.push(...diffJson(a[i], b[i], p));
    }
    return out;
  }
  if (typeof a === 'string' && typeof b === 'string' && (/\n/.test(a) || /\n/.test(b))) {
    const hunks = unifiedHunks(a, b);
    return hunks.length ? [`${where}:`, ...hunks.map((l) => `  ${l}`)] : [`${where}: only line endings differ`];
  }
  return [`${where}: ${show(a)} -> ${show(b)}`];
}

function diffFile(file: string, a: string | undefined, b: string | undefined): string[] {
  if (a === b) return [];
  if (file.endsWith('.json')) {
    if (a === undefined || b === undefined) return []; // reported by the caller as new / gone
    try {
      return diffJson(JSON.parse(a), JSON.parse(b));
    } catch {
      return unifiedHunks(a, b); // edited by hand: compare as text
    }
  }
  return unifiedHunks(a ?? '', b ?? '');
}

/** Suffix after the object's base name: pairs the files of a renamed object. */
function fileType(file: string): string {
  const m = /(\.plcopen\.xml|\.(?:textlist|visu|tasks|libraries)\.json|\.st)$/.exec(file);
  return m ? m[1] : file;
}

export function diffObjectFiles(a: MirrorObject, b: MirrorObject, base: MirrorSnapshot, other: MirrorSnapshot): FileDiff[] {
  const fa = new Map(a.files.map((f) => [fileType(f.file), f.file]));
  const fb = new Map(b.files.map((f) => [fileType(f.file), f.file]));
  const out: FileDiff[] = [];
  for (const type of new Set([...fa.keys(), ...fb.keys()])) {
    const na = fa.get(type);
    const nb = fb.get(type);
    const file = nb ?? (na as string);
    if (na === undefined || nb === undefined) {
      // One side was exported without this content: nothing to compare.
      if ((na === undefined ? a : b).contentSkipped) continue;
      out.push({ file, lines: [na === undefined ? 'file added' : 'file removed'] });
      continue;
    }
    const ta = base.files.get(na);
    const tb = other.files.get(nb);
    if (ta === tb) continue;
    const lines = diffFile(file, ta, tb);
    if (lines.length) out.push({ file, lines });
  }
  return out;
}

const parentOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf('/')));
const nameOf = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

/** Matches the objects of two mirrors: pair = b -> a, free = objects of a without a partner. */
export function pairObjects(a: MirrorObject[], b: MirrorObject[]): { pair: Map<MirrorObject, MirrorObject>; free: Set<MirrorObject> } {
  // Same GUID and path, then same GUID (renamed / moved), then same path (re-created).
  const pair = new Map<MirrorObject, MirrorObject>();
  const free = new Set(a);
  const match = (key: (o: MirrorObject) => string): void => {
    const index = new Map<string, MirrorObject>();
    for (const o of free) if (!index.has(key(o))) index.set(key(o), o);
    for (const o of b) {
      const hit = pair.has(o) ? undefined : index.get(key(o));
      if (hit && free.delete(hit)) pair.set(o, hit);
    }
  };
  match((o) => `${o.guid}|${o.path}`);
  match((o) => o.guid);
  match((o) => o.path);
  return { pair, free };
}

export function diffSnapshots(base: MirrorSnapshot, other: MirrorSnapshot, scope?: string): MirrorDiff {
  let a = base.manifest.objects;
  let b = other.manifest.objects;
  // A partly exported mirror says nothing about the rest of the project.
  for (const scopes of [base.manifest.scopes, other.manifest.scopes]) {
    if (!scopes) continue;
    const matchers = scopes.map(scopeMatcher);
    const hit = (o: MirrorObject): boolean => matchers.some((m) => m(o.path));
    a = a.filter(hit);
    b = b.filter(hit);
  }
  if (scope) {
    const match = scopeMatcher(resolveScope(scope, [...a, ...b].map((o) => o.path)));
    a = a.filter((o) => match(o.path));
    b = b.filter((o) => match(o.path));
  }

  const { pair, free } = pairObjects(a, b);

  const renames = new Map<string, string>(); // new path -> old path
  for (const [o, old] of pair) if (o.path !== old.path) renames.set(o.path, old.path);

  const objects: ObjectDiff[] = [];
  let unchanged = 0;
  for (const o of b) {
    const old = pair.get(o);
    if (!old) {
      const diffs = o.files
        .map((f) => ({ file: f.file, lines: diffFile(f.file, undefined, other.files.get(f.file)) }))
        .filter((d) => d.lines.length && d.file.endsWith('.st'));
      objects.push({ status: 'added', path: o.path, kind: o.kind, diffs });
      continue;
    }
    const diffs = diffObjectFiles(old, o, base, other);
    const moved = o.path !== old.path;
    // A member that only moved along with its renamed owner is not a change of its own.
    const implied = moved && nameOf(o.path) === nameOf(old.path) && renames.get(parentOf(o.path)) === parentOf(old.path);
    // A kind that an older tool version did not know yet is no change of the object.
    const sameKind = o.kind === old.kind ||
      (o.typeGuid === old.typeGuid && (o.kind === 'unsupported' || old.kind === 'unsupported'));
    const kindChanged = !sameKind || o.language !== old.language;
    if ((!moved || implied) && !diffs.length && !kindChanged) { unchanged++; continue; }
    const d: ObjectDiff = { status: moved && !implied ? 'renamed' : 'changed', path: o.path, kind: o.kind, diffs };
    if (moved) d.oldPath = old.path;
    if (kindChanged) d.oldKind = old.language ? `${old.kind}, ${old.language}` : old.kind;
    objects.push(d);
  }
  for (const o of a) {
    if (free.has(o)) {
      objects.push({ status: 'removed', path: o.path, kind: o.kind, diffs: [] });
    }
  }
  return { objects, unchanged };
}

export interface DiffFormatOptions {
  baseLabel: string;
  otherLabel: string;
  maxLinesPerFile: number;
  maxLinesTotal: number;
  warnings?: string[];
}

const MAX_OBJECTS = 200;

export function formatDiff(d: MirrorDiff, opts: DiffFormatOptions): string {
  const count = (s: ObjectDiff['status']): number => d.objects.filter((o) => o.status === s).length;
  const out = [
    `Source mirror diff: ${opts.baseLabel} -> ${opts.otherLabel}`,
    `${count('added')} added, ${count('removed')} removed, ${count('changed')} changed, ${count('renamed')} renamed, ${d.unchanged} unchanged.`,
  ];
  for (const w of opts.warnings ?? []) out.push(`WARNING: ${w}`);
  if (!d.objects.length) return [...out, 'No differences.'].join('\n');
  return [...out, ...formatObjects(d.objects, opts.maxLinesPerFile, opts.maxLinesTotal)].join('\n');
}

/** Object list followed by the diffs, within the line limits. */
export function formatObjects(objects: ObjectDiff[], maxLinesPerFile: number, maxLinesTotal: number): string[] {
  if (!objects.length) return [];
  const out = [''];
  for (const o of objects.slice(0, MAX_OBJECTS)) {
    const from = o.oldPath ? ` (was ${o.oldPath})` : '';
    const kind = o.oldKind ? `${o.oldKind} -> ${o.kind}` : o.kind;
    out.push(`${o.status.padEnd(8)} ${o.path}${from} [${kind}]`);
  }
  if (objects.length > MAX_OBJECTS) out.push(`+${objects.length - MAX_OBJECTS} more object(s)`);

  let left = maxLinesTotal;
  const omitted: string[] = [];
  for (const o of objects) {
    for (const f of o.diffs) {
      if (left <= 0) { omitted.push(f.file); continue; }
      const lines = cutLines(f.lines, Math.min(maxLinesPerFile, left));
      left -= lines.length;
      out.push('', `--- ${f.file}`, ...lines);
    }
  }
  if (omitted.length) {
    out.push('', `Total diff limit reached; not shown: ${omitted.slice(0, 20).join(', ')}${omitted.length > 20 ? `, +${omitted.length - 20} more` : ''}. ` +
      'Use scope or a higher maxDiffLines.');
  }
  return out;
}
