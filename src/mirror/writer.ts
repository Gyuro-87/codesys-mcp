/**
 * Writes a mirror snapshot to a folder and reads it back. Only files listed in
 * the folder's own mirror.json are ever overwritten or deleted.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  MANIFEST_FILE, MIRROR_FORMAT, MirrorManifest, MirrorObject, MirrorSnapshot, scopeMatcher, stableJson, toLf,
} from './format';

/** Absolute path of a mirror file; throws if a (hand-edited) manifest points outside the folder. */
function inside(dir: string, file: string): string {
  const root = path.resolve(dir);
  const full = path.resolve(root, file);
  if (typeof file !== 'string' || !file || path.isAbsolute(file) || !full.startsWith(root + path.sep)) {
    throw new Error(`${MANIFEST_FILE} lists a file outside the mirror folder: ${file}`);
  }
  return full;
}

/** Manifest of a mirror folder, null if there is none. */
export function readManifest(dir: string): MirrorManifest | null {
  const file = path.join(dir, MANIFEST_FILE);
  if (!fs.existsSync(file)) return null;
  let m: MirrorManifest;
  try {
    m = JSON.parse(fs.readFileSync(file, 'utf8')) as MirrorManifest;
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (m?.format !== MIRROR_FORMAT || !Array.isArray(m.objects)) {
    throw new Error(`${file} is not a source mirror manifest of format ${MIRROR_FORMAT}.`);
  }
  for (const o of m.objects) {
    if (typeof o?.path !== 'string' || !Array.isArray(o.files)) throw new Error(`${file}: invalid object entry.`);
    for (const f of o.files) inside(dir, f?.file);
  }
  return m;
}

/** Mirror folder -> snapshot, with the contents as they are on disk now. */
export function loadSnapshot(dir: string): MirrorSnapshot {
  const manifest = readManifest(dir);
  if (!manifest) throw new Error(`No ${MANIFEST_FILE} in ${dir}: not a source mirror.`);
  if (manifest.incomplete) throw new Error(`The last export to ${dir} was interrupted; run export_source_mirror again.`);
  const files = new Map<string, string>();
  const warnings: string[] = [];
  for (const o of manifest.objects) {
    for (const f of o.files) {
      const full = inside(dir, f.file);
      if (fs.existsSync(full)) files.set(f.file, toLf(fs.readFileSync(full, 'utf8')));
      else warnings.push(`${f.file}: listed in ${MANIFEST_FILE} but missing on disk`);
    }
  }
  return { manifest, files, warnings };
}

export interface WriteOptions {
  dryRun?: boolean;
  /** Resolved scope of this export; objects outside it keep their files and entries. */
  scope?: string | null;
}

export interface WriteResult {
  added: string[];
  changed: string[];
  unchanged: number;
  removed: string[];
  manifest: MirrorManifest;
  /** Project name of the previous manifest if it was another one. */
  otherProject?: string;
}

function writeAtomic(full: string, text: string): void {
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const tmp = `${full}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, full);
}

/** Old entries outside the scope stay; the order follows the new tree, stale entries go last. */
function mergeObjects(fresh: MirrorObject[], kept: MirrorObject[], treeOrder: string[]): MirrorObject[] {
  if (!kept.length) return fresh;
  const rank = new Map<string, number>();
  treeOrder.forEach((p, i) => { if (!rank.has(p)) rank.set(p, i); });
  return [...fresh, ...kept]
    .map((o, i) => ({ o, i, r: rank.get(o.path) ?? Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.o);
}

/**
 * Bring the folder to the state of the snapshot. `treeOrder`: paths of all
 * project objects (also those outside the scope) for the manifest order.
 */
export function writeSnapshot(dir: string, snap: MirrorSnapshot, treeOrder: string[], opts: WriteOptions = {}): WriteResult {
  const exists = fs.existsSync(dir);
  if (exists && !fs.statSync(dir).isDirectory()) throw new Error(`${dir} is not a folder.`);
  const prev = exists ? readManifest(dir) : null;
  if (exists && !prev && fs.readdirSync(dir).length > 0) {
    throw new Error(`${dir} is not empty and has no ${MANIFEST_FILE}; refusing to write into a folder that is not a source mirror.`);
  }

  const inScope = scopeMatcher(opts.scope);
  const kept = (prev?.objects ?? []).filter((o) => !inScope(o.path));
  const files = snap.files;

  // Content that was not read this time (includeNonText=false, read error) keeps its old file.
  const prevByPath = new Map((prev?.objects ?? []).map((o) => [o.path, o]));
  const fresh = snap.manifest.objects.map((o): MirrorObject => {
    if (!o.contentSkipped) return o;
    const have = new Set(o.files.map((f) => f.file));
    const carried = (prevByPath.get(o.path)?.files ?? []).filter((f) => !have.has(f.file) && !files.has(f.file));
    return { ...o, files: [...o.files, ...carried] };
  });

  const objects = mergeObjects(fresh, kept, treeOrder);
  const manifest: MirrorManifest = { ...snap.manifest, objects };
  delete manifest.scopes;
  if (opts.scope && !(prev && !prev.scopes)) {
    manifest.scopes = [...new Set([...(prev?.scopes ?? []), opts.scope])].sort();
  }

  const lower = (s: string): string => s.toLowerCase();
  const prevFiles = (prev?.objects ?? []).flatMap((o) => o.files.map((f) => f.file));
  const owned = new Set(prevFiles.map(lower));
  const wanted = new Set(objects.flatMap((o) => o.files.map((f) => lower(f.file))));
  const keptFiles = new Set(kept.flatMap((o) => o.files.map((f) => lower(f.file))));

  const result: WriteResult = { added: [], changed: [], unchanged: 0, removed: [], manifest };
  if (prev && prev.project !== manifest.project) result.otherProject = prev.project;
  const writes: Array<[string, string]> = [];
  for (const [file, text] of files) {
    const full = inside(dir, file);
    if (keptFiles.has(lower(file))) {
      throw new Error(`${file} already belongs to an object outside the scope; export without scope.`);
    }
    if (!fs.existsSync(full)) {
      result.added.push(file);
    } else {
      // Line endings are not compared: git may have checked the file out with CRLF.
      const same = toLf(fs.readFileSync(full, 'utf8')) === text;
      if (!same && !owned.has(lower(file))) {
        throw new Error(`${full} exists but is not part of the mirror (not in ${MANIFEST_FILE}); move it away first.`);
      }
      if (same) { result.unchanged++; continue; }
      result.changed.push(file);
    }
    writes.push([full, text]);
  }
  const removals = [...new Set(prevFiles)].filter((f) => !wanted.has(lower(f)) && fs.existsSync(inside(dir, f)));
  result.removed = removals;
  if (opts.dryRun) return result;

  fs.mkdirSync(dir, { recursive: true });
  const manifestFile = path.join(dir, MANIFEST_FILE);
  if (writes.length || removals.length) {
    // Own both the old and the new files first, so an interrupted export can be repeated.
    writeAtomic(manifestFile, stableJson({ ...manifest, incomplete: true, objects: [...objects, ...(prev?.objects ?? [])] }));
  }
  for (const f of removals) {
    fs.rmSync(inside(dir, f), { force: true });
    removeEmptyParents(dir, f);
  }
  for (const [full, text] of writes) writeAtomic(full, text);
  const text = stableJson(manifest);
  if (!fs.existsSync(manifestFile) || toLf(fs.readFileSync(manifestFile, 'utf8')) !== text) writeAtomic(manifestFile, text);
  return result;
}

function removeEmptyParents(dir: string, file: string): void {
  const root = path.resolve(dir);
  for (let d = path.dirname(inside(dir, file)); d !== root; d = path.dirname(d)) {
    try {
      fs.rmdirSync(d); // fails on a folder that is not empty
    } catch {
      return;
    }
  }
}
