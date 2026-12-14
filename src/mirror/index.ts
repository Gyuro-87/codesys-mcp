/** Glue between the collector script and the pure mirror modules, plus the reply texts of the tools. */

import { encodePayload } from '../pou-edit';
import {
  BuildOptions, MirrorSnapshot, RawMirror, RawMirrorObject, buildSnapshot, isGlob, objectPath, scopeRegexSource,
} from './format';
import { WriteResult } from './writer';

export const COLLECT_HELPERS = [
  '_text_utils', 'require_project_open', 'find_object_by_path', '_textlist_utils', '_visu_utils', '_mirror_utils', '_task_utils', '_libman_utils',
];

function cleanScope(scope?: string): string {
  return (scope ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

/** Template parameters of mirror_collect.py. */
export function collectParams(projectFile: string, scope: string | undefined, includeNonText: boolean): Record<string, string> {
  const s = cleanScope(scope);
  const glob = isGlob(s);
  return {
    PROJECT_FILE_PATH: projectFile,
    SCOPE_B64: encodePayload({ path: s && !glob ? s : null, regex: glob ? scopeRegexSource(s) : null }),
    INCLUDE_NON_TEXT: includeNonText ? '1' : '0',
  };
}

export interface Collected {
  snapshot: MirrorSnapshot;
  /** Resolved scope (full path or glob), null = whole project. */
  scope: string | null;
  treeOrder: string[];
  unsupported: RawMirrorObject[];
  /** Image files of the project (names only). */
  imageFiles: number;
  /** Content that mirrored objects have, but the mirror does not hold. */
  gaps: string[];
}

export function fromCollected(raw: RawMirror, scope: string | undefined, opts: Omit<BuildOptions, 'scopes'>): Collected {
  const s = cleanScope(scope);
  const resolved = s ? raw.scopePath ?? s : null;
  if (resolved && !raw.objects.some((o) => o.inScope)) throw new Error(`No object matches the scope '${scope}'.`);
  const has = (...kinds: string[]): number => raw.objects.filter((o) => o.inScope && kinds.includes(o.kind)).length;
  const devices = has('device');
  const gaps: string[] = [];
  if (devices) gaps.push(`parameters and I/O mappings of ${devices} device(s)`);
  if (has('gvl', 'nvlReceiver')) gaps.push('network settings of variable lists (list ID, port, ...)');
  return {
    snapshot: buildSnapshot(raw, { ...opts, scopes: resolved ? [resolved] : undefined }),
    scope: resolved,
    treeOrder: raw.objects.map(objectPath),
    unsupported: raw.objects.filter((o) => o.inScope && (o.kind === 'unsupported' || o.language === 'IL')),
    imageFiles: has('imageFile'),
    gaps,
  };
}

const MAX_LISTED = 50;
const MAX_SKIPPED = 20;

export function formatExport(dir: string, r: WriteResult, c: Collected, dryRun: boolean, seconds: number): string {
  const out = [
    `Source mirror ${dir}${c.scope ? ` (scope ${c.scope})` : ''}: ${dryRun ? 'DRY RUN (nothing written)' : 'written'}.`,
    `${c.snapshot.manifest.objects.length} object(s); files: ${r.added.length} added, ${r.changed.length} changed, ` +
      `${r.unchanged} unchanged, ${r.removed.length} removed (${seconds.toFixed(1)} s).`,
  ];
  if (r.otherProject) out.push(`WARNING: the folder was the mirror of another project (${r.otherProject}).`);
  for (const w of c.snapshot.warnings) out.push(`WARNING: ${w}`);
  // Changed and removed first: on a first export everything is "added".
  const list = [
    ...r.changed.map((f) => `changed  ${f}`),
    ...r.removed.map((f) => `removed  ${f}`),
    ...r.added.map((f) => `added    ${f}`),
  ];
  if (list.length) out.push('', ...list.slice(0, MAX_LISTED));
  if (list.length > MAX_LISTED) out.push(`+${list.length - MAX_LISTED} more`);
  const names = c.unsupported.map((o) => `${objectPath(o)}${o.language ? ` (${o.language} body)` : ''}`);
  const skipped = names.slice(0, MAX_SKIPPED);
  if (names.length > MAX_SKIPPED) skipped.push(`+${names.length - MAX_SKIPPED} more`);
  if (c.imageFiles) skipped.push(`${c.imageFiles} image file(s)`);
  if (skipped.length) out.push('', `Not mirrored (listed in mirror.json only): ${skipped.join(', ')}`);
  if (c.gaps.length) out.push('', `Never in the mirror: ${c.gaps.join('; ')}. Use create_project_archive for a full backup.`);
  return out.join('\n');
}
