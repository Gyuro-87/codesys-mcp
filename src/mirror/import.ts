/**
 * import_source_mirror: compares a mirror with the live project and plans the
 * writes that bring the textual objects back to the mirror state. Pure; the
 * plan is applied by src/scripts/mirror_import.py.
 */

import { parseHeader } from '../pou-compose';
import { ObjectDiff, diffObjectFiles, pairObjects } from './diff';
import { MirrorObject, MirrorSnapshot, refineKind, resolveScope, scopeMatcher, toLf } from './format';
import { unifiedHunks } from './line-diff';

const POU_KINDS = new Set(['program', 'functionBlock', 'function', 'pou']);
const DUT_KINDS = new Set(['struct', 'enum', 'union', 'alias', 'dut']);
/** Kinds that can be written, created and deleted. */
const CODE_KINDS = new Set([
  ...POU_KINDS, ...DUT_KINDS,
  'method', 'action', 'transition', 'property', 'propertyAccessor', 'interface', 'gvl', 'persistentGvl',
]);

export interface ImportOp {
  op: 'folder' | 'create' | 'write' | 'delete';
  /** Tree path in the live project. */
  path: string;
  name: string;
  kind: string;
  /** write / delete: the live object. */
  guid?: string;
  /** folder / create: the live parent; absent when the parent is created by an earlier op. */
  parentGuid?: string;
  parentPath?: string;
  declaration?: string;
  implementation?: string;
  /** create property: its type and the accessors to keep (CODESYS creates both). */
  propertyType?: string;
  accessors?: string[];
}

export interface ImportPlan {
  ops: ImportOp[];
  /** What the ops change, live project -> mirror. */
  diffs: ObjectDiff[];
  refused: Array<{ path: string; reason: string }>;
  /** Differ from the mirror, but are never imported (visualizations, graphical bodies, ...). */
  notImported: string[];
  /** Live objects that are not in the mirror and were left alone. */
  extra: string[];
  unchanged: number;
  warnings: string[];
}

export interface StSections {
  declaration?: string;
  implementation?: string;
  /** Implementation exists but is not text: 'external' or 'unsupported'. */
  opaque?: string;
}

/** Sections of a mirror .st file; null if the marker lines are damaged. */
export function parseStFile(text: string): StSections | null {
  const lines = toLf(text).split('\n');
  const marker = /^\(\*@mirror (DECLARATION|IMPLEMENTATION)(?: (external|unsupported)=.*)?\*\)$/;
  const first = marker.exec(lines[0]);
  if (!first) return null;
  const out: StSections = {};
  let implAt = 0;
  if (first[1] === 'DECLARATION') {
    implAt = lines.findIndex((l) => marker.exec(l)?.[1] === 'IMPLEMENTATION');
    out.declaration = lines.slice(1, implAt < 0 ? undefined : implAt).join('\n') + (implAt > 1 ? '\n' : '');
    if (implAt < 0) return out;
  }
  const opaque = marker.exec(lines[implAt])?.[2];
  const body = lines.slice(implAt + 1).join('\n');
  if (opaque) {
    if (body.trim() !== '') return null;
    out.opaque = opaque;
  } else {
    out.implementation = body;
  }
  return out;
}

const same = (a: string | undefined, b: string | undefined): boolean =>
  (a ?? '').replace(/\n+$/, '') === (b ?? '').replace(/\n+$/, '');
const parentOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf('/')));
const nameOf = (p: string): string => p.slice(p.lastIndexOf('/') + 1);
const isSt = (f: { file: string }): boolean => f.file.endsWith('.st');

function currentKind(o: MirrorObject, declaration: string | undefined): string {
  if (POU_KINDS.has(o.kind)) return refineKind('pou', declaration);
  if (DUT_KINDS.has(o.kind)) return refineKind('dut', declaration);
  return o.kind;
}

/** The declaration must name the object, else the project gets a compile error. */
function headerError(kind: string, name: string, declaration: string | undefined): string | null {
  if (declaration === undefined || ['gvl', 'persistentGvl', 'propertyAccessor'].includes(kind)) return null;
  const h = parseHeader(declaration);
  if (h && h.name.toUpperCase() !== name.toUpperCase()) {
    return `the declaration in the mirror names '${h.name}', the object is '${name}'`;
  }
  return null;
}

export interface PlanOptions {
  scope?: string;
  deleteMissing?: boolean;
}

export function planImport(mirror: MirrorSnapshot, live: MirrorSnapshot, opts: PlanOptions = {}): ImportPlan {
  const plan: ImportPlan = {
    ops: [], diffs: [], refused: [], notImported: [], extra: [], unchanged: 0, warnings: [...live.warnings],
  };
  let wanted = mirror.manifest.objects;
  let present = live.manifest.objects;
  if (mirror.manifest.scopes) {
    const matchers = mirror.manifest.scopes.map(scopeMatcher);
    const hit = (o: MirrorObject): boolean => matchers.some((m) => m(o.path));
    wanted = wanted.filter(hit);
    present = present.filter(hit);
  }
  // Paired before the scope filter: an object renamed out of the scope is not missing.
  const { pair, free } = pairObjects(present, wanted);
  const inScope = opts.scope
    ? scopeMatcher(resolveScope(opts.scope, [...wanted, ...present].map((o) => o.path)))
    : () => true;

  const livePaths = new Map(live.manifest.objects.map((o) => [o.path.toLowerCase(), o]));
  const creating = new Set<string>(); // lower-case paths of planned folders / objects
  const refusedPaths = new Set<string>();
  const refuse = (path: string, reason: string): void => {
    refusedPaths.add(path.toLowerCase());
    plan.refused.push({ path, reason });
  };
  const diffOf = (status: ObjectDiff['status'], o: MirrorObject, from: string, to: string): void => {
    const file = o.files.find(isSt)?.file;
    plan.diffs.push({
      status, path: o.path, kind: o.kind,
      diffs: file ? [{ file, lines: unifiedHunks(from, to) }] : [],
    });
  };

  for (const o of wanted) {
    if (!inScope(o.path)) continue;
    const old = pair.get(o);
    const isCode = CODE_KINDS.has(o.kind);
    const stFile = o.files.find(isSt)?.file;
    const text = stFile === undefined ? undefined : mirror.files.get(stFile);

    if (old && old.path !== o.path) {
      const implied = nameOf(old.path) === nameOf(o.path) && refusedPaths.has(parentOf(o.path).toLowerCase());
      const changed = diffObjectFiles(old, o, live, mirror).length > 0;
      if (implied && !changed) { refusedPaths.add(o.path.toLowerCase()); continue; }
      refuse(o.path, implied
        ? `its owner was renamed or moved (now ${old.path})`
        : `renamed or moved in the project (now ${old.path}); rename or move it back first (rename_object)`);
      continue;
    }

    if (!isCode) {
      if (!old) {
        const at = parentOf(o.path);
        const parent = livePaths.get(at.toLowerCase());
        if (o.kind === 'folder' && (creating.has(at.toLowerCase()) || (parent && !refusedPaths.has(at.toLowerCase())))) {
          creating.add(o.path.toLowerCase());
          plan.ops.push({ op: 'folder', path: o.path, name: nameOf(o.path), kind: o.kind, parentGuid: parent?.guid, parentPath: at });
          plan.diffs.push({ status: 'added', path: o.path, kind: o.kind, diffs: [] });
        } else {
          refuse(o.path, `missing in the project; a ${o.kind} cannot be created from the mirror`);
        }
      } else if (diffObjectFiles(old, o, live, mirror).length) {
        // By the live kind too: mirrors up to 0.16.0 list these objects as 'unsupported'.
        const nvl = o.kind === 'nvlReceiver' || old.kind === 'nvlReceiver';
        plan.notImported.push(nvl
          ? `${o.path} (received network variable list: change the sender's .gvl file and import it in the IDE)`
          : o.path);
      } else {
        plan.unchanged++;
      }
      continue;
    }

    if (text === undefined) {
      refuse(o.path, stFile ? `${stFile} is missing in the mirror folder` : 'the mirror holds no text for it');
      continue;
    }
    const want = parseStFile(text);
    if (!want) {
      refuse(o.path, `the '(*@mirror ...*)' marker lines of ${stFile} are damaged`);
      continue;
    }
    const kind = currentKind(o, want.declaration);

    if (!old) {
      const at = parentOf(o.path);
      const key = at.toLowerCase();
      const parent = livePaths.get(key);
      const bad = headerError(kind, nameOf(o.path), want.declaration);
      if (refusedPaths.has(key) || (!parent && !creating.has(key))) {
        refuse(o.path, `its parent '${at}' is not available`);
      } else if (livePaths.has(o.path.toLowerCase())) {
        refuse(o.path, 'another object has this path in the project');
      } else if (want.opaque && kind === 'propertyAccessor' && creating.has(key)) {
        refuse(o.path, `created with its property, but with an EMPTY ST body; the ${o.language ?? 'graphical'} body cannot be rebuilt from the mirror`);
      } else if (want.opaque) {
        refuse(o.path, `missing in the project; a ${o.language ?? 'graphical'} body cannot be rebuilt from the mirror`);
      } else if (bad) {
        refuse(o.path, bad);
      } else if (kind === 'propertyAccessor') {
        // Created together with its property; CODESYS cannot add one later.
        if (!creating.has(key)) refuse(o.path, 'CODESYS has no script function to add an accessor to an existing property');
        else {
          plan.ops.push({ op: 'write', path: o.path, name: nameOf(o.path), kind, parentPath: at, ...sections(want) });
          diffOf('added', o, '', text);
        }
      } else {
        const op: ImportOp = {
          op: 'create', path: o.path, name: nameOf(o.path), kind, parentGuid: parent?.guid, parentPath: at, ...sections(want),
        };
        if (kind === 'property') {
          op.propertyType = parseHeader(want.declaration ?? '')?.type;
          op.accessors = wanted
            .filter((x) => x.kind === 'propertyAccessor' && parentOf(x.path) === o.path).map((x) => nameOf(x.path));
          if (!op.propertyType) { refuse(o.path, 'the property type cannot be read from its declaration'); continue; }
        }
        if (kind === 'pou') { refuse(o.path, 'the declaration has no PROGRAM / FUNCTION_BLOCK / FUNCTION header'); continue; }
        creating.add(o.path.toLowerCase());
        plan.ops.push(op);
        diffOf('added', o, '', text);
      }
      continue;
    }

    const have = parseStFile(live.files.get(old.files.find(isSt)?.file ?? '') ?? '');
    if (!have) { refuse(o.path, 'the object could not be read in the project'); continue; }
    if (o.typeGuid !== old.typeGuid || (POU_KINDS.has(o.kind) && kind !== old.kind)) {
      refuse(o.path, `is a ${old.kind} in the project and a ${kind} in the mirror`);
      continue;
    }
    const lang = (s: StSections, m: MirrorObject): string => (s.opaque ? m.language ?? s.opaque : s.implementation !== undefined ? 'ST' : 'none');
    if (lang(want, o) !== lang(have, old)) {
      refuse(o.path, `implementation language differs: ${lang(have, old)} in the project, ${lang(want, o)} in the mirror`);
      continue;
    }
    if ((want.declaration === undefined) !== (have.declaration === undefined)) {
      refuse(o.path, 'the DECLARATION section exists on one side only');
      continue;
    }
    if (diffObjectFiles(old, o, live, mirror).some((d) => !d.file.endsWith('.st'))) plan.notImported.push(`${o.path} (${o.language} body)`);

    const op: ImportOp = { op: 'write', path: old.path, name: nameOf(old.path), kind, guid: old.guid };
    if (!same(want.declaration, have.declaration)) op.declaration = want.declaration;
    if (!same(want.implementation, have.implementation)) op.implementation = want.implementation;
    if (op.declaration === undefined && op.implementation === undefined) { plan.unchanged++; continue; }
    const bad = headerError(kind, nameOf(old.path), op.declaration);
    if (bad) { refuse(o.path, bad); continue; }
    plan.ops.push(op);
    diffOf('changed', o, live.files.get(old.files.find(isSt)?.file ?? '') ?? '', text);
  }

  // Members of a missing or renamed owner are covered by the owner.
  const covered = new Set<string>();
  const renamedOwners = [...pair].filter(([o, old]) => o.path !== old.path).map(([, old]) => old.path);
  const deletes: ImportOp[] = [];
  for (const o of present) {
    if (!free.has(o) || !CODE_KINDS.has(o.kind) || !inScope(o.path)) continue;
    const owner = parentOf(o.path);
    if (covered.has(owner)) { covered.add(o.path); continue; }
    if (renamedOwners.some((r) => o.path.startsWith(`${r}/`))) continue;
    covered.add(o.path);
    if (!opts.deleteMissing) { plan.extra.push(o.path); continue; }
    deletes.push({ op: 'delete', path: o.path, name: nameOf(o.path), kind: o.kind, guid: o.guid });
    plan.diffs.push({ status: 'removed', path: o.path, kind: o.kind, diffs: [] });
  }
  // Deleted first: a name may be needed again.
  plan.ops.unshift(...deletes);
  return plan;
}

function sections(s: StSections): Pick<ImportOp, 'declaration' | 'implementation'> {
  const out: Pick<ImportOp, 'declaration' | 'implementation'> = {};
  if (s.declaration !== undefined) out.declaration = s.declaration;
  if (s.implementation !== undefined) out.implementation = s.implementation;
  return out;
}

export interface ImportResult {
  backups: string[];
}

const MAX_LISTED = 50;

/** '<title>' plus an indented list, cut after 50 entries; nothing for an empty list. */
export function listBlock(title: string, items: string[]): string[] {
  if (!items.length) return [];
  const rest = items.length - MAX_LISTED;
  return ['', title, ...items.slice(0, MAX_LISTED).map((i) => `- ${i}`), ...(rest > 0 ? [`+${rest} more`] : [])];
}

export function formatImport(
  plan: ImportPlan, labels: { mirror: string; project: string }, dryRun: boolean, body: string[], result?: ImportResult
): string {
  const n = (op: ImportOp['op']): number => plan.ops.filter((o) => o.op === op).length;
  const created = plan.diffs.filter((d) => d.status === 'added').length;
  const out = [
    `Source mirror import: ${labels.mirror} -> ${labels.project}`,
    !plan.ops.length ? 'Nothing to import.' : dryRun ? 'DRY RUN (nothing written; pass dryRun=false to apply).' : 'Written, project saved.',
    `${plan.diffs.filter((d) => d.status === 'changed').length} changed, ${created} created, ${n('delete')} deleted, ` +
      `${plan.refused.length} refused, ${plan.unchanged} unchanged.`,
    ...plan.warnings.map((w) => `WARNING: ${w}`),
  ];
  out.push(...listBlock('Refused:', plan.refused.map((r) => `${r.path}: ${r.reason}`)));
  out.push(...listBlock('Differ from the mirror, but are never imported:', plan.notImported));
  out.push(...listBlock('In the project, not in the mirror (kept; deleteMissing=true deletes them):', plan.extra));
  out.push(...body);
  if (result?.backups.length) out.push(...listBlock('Backups (native export):', result.backups));
  return out.join('\n');
}
