/**
 * Source mirror format (v1): collected project objects -> files and manifest.
 * Pure functions, no CODESYS and no file system access. See dev/SPEC_SOURCE_MIRROR.md.
 */

import { createHash } from 'crypto';
import { globToRegex } from '../browse';
import { LibraryReference } from '../libraries';
import { RawVisualization, visualizationBody } from '../visu';
import { TextListContent, textListBody } from '../textlists';

export const MIRROR_FORMAT = 1;
export const MANIFEST_FILE = 'mirror.json';

/** One object of src/scripts/mirror_collect.py, in tree order. */
export interface RawMirrorObject {
  /** Names from the project root down to the object. */
  segments: string[];
  guid: string;
  typeGuid: string;
  /** Kind by type GUID; 'pou' and 'dut' are refined by the declaration (refineKind). */
  kind: string;
  /** false: listed only, nothing was read. */
  inScope: boolean;
  /** Implementation language: ST, FBD, LD, IL, CFC, SFC or an unknown type name. */
  language?: string;
  declaration?: string;
  implementation?: string;
  /** PLCopenXML export of a graphical implementation (whole document). */
  xml?: string;
  textlist?: TextListContent;
  visualization?: RawVisualization;
  tasks?: unknown;
  libraries?: LibraryReference[];
  /** Reading this object failed (partly). */
  error?: string;
}

export interface RawMirror {
  project: string;
  /** Resolved tree path of a plain scope path, null for a glob or no scope. */
  scopePath: string | null;
  objects: RawMirrorObject[];
}

export interface MirrorFile {
  file: string;
  sha256: string;
}

export interface MirrorObject {
  path: string;
  kind: string;
  guid: string;
  typeGuid: string;
  language?: string;
  files: MirrorFile[];
  /** Content exists but is not (completely) in the mirror: includeNonText=false or a read error. */
  contentSkipped?: boolean;
}

export interface MirrorManifest {
  format: number;
  tool: string;
  codesysVersion: string;
  project: string;
  /** Only these parts of the project were ever exported; absent = whole project. */
  scopes?: string[];
  /** Written before the files and removed after them: an export was interrupted. */
  incomplete?: boolean;
  objects: MirrorObject[];
}

/** A mirror in memory: manifest plus file contents by mirror-relative path. */
export interface MirrorSnapshot {
  manifest: MirrorManifest;
  files: Map<string, string>;
  warnings: string[];
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function toLf(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** LF line endings and exactly one newline at the end ('' stays empty). */
function block(text: string): string {
  const t = toLf(text).replace(/\n+$/, '');
  return t === '' ? '' : `${t}\n`;
}

/** JSON with sorted keys, 2-space indent and one trailing newline. */
export function stableJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v === null || typeof v !== 'object') return v;
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, x]) => [k, sort(x)])
    );
  };
  return `${JSON.stringify(sort(value), null, 2)}\n`;
}

/** Object name -> Windows-safe file or folder name. */
export function sanitizeSegment(name: string): string {
  // eslint-disable-next-line no-control-regex
  let s = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, (m) => '_'.repeat(m.length));
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)) s = `_${s}`;
  return s || '_';
}

const STRIP = /\(\*[\s\S]*?\*\)|\/\/[^\n]*|\{[^}]*\}/g;

/** 'pou' / 'dut' -> program, functionBlock, function / struct, enum, union, alias. */
export function refineKind(kind: string, declaration: string | undefined): string {
  if (declaration === undefined) return kind;
  const text = declaration.replace(STRIP, ' ');
  if (kind === 'pou') {
    const m = /^\s*(PROGRAM|FUNCTION_BLOCK|FUNCTION)\b/i.exec(text);
    if (!m) return kind;
    return { PROGRAM: 'program', FUNCTION_BLOCK: 'functionBlock', FUNCTION: 'function' }[m[1].toUpperCase()] as string;
  }
  if (kind === 'dut') {
    if (/:\s*STRUCT\b/i.test(text)) return 'struct';
    if (/:\s*UNION\b/i.test(text)) return 'union';
    if (/:\s*\(/.test(text)) return 'enum';
    return 'alias';
  }
  return kind;
}

/** Element that directly holds the <body> of an object in its PLCopenXML export. */
function bodyOwner(kind: string, name: string): string {
  switch (kind) {
    case 'method': return 'Method';
    case 'action': return 'action';
    case 'transition': return 'transition';
    case 'propertyAccessor': return name.toLowerCase() === 'get' ? 'GetAccessor' : 'SetAccessor';
    default: return 'pou';
  }
}

/**
 * The object's own <body> element, cut unchanged (except line endings) out of
 * a PLCopenXML export. The rest is dropped: timestamps, the declaration (it is
 * in the .st file) and, for methods / actions, the body of the owner POU.
 * null = not found.
 */
export function extractBody(xml: string, owner: string): string | null {
  const text = toLf(xml);
  const token = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)([^\s/>]+)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;
  const stack: string[] = [];
  let start = -1;
  let startDepth = -1;
  for (let m = token.exec(text); m; m = token.exec(text)) {
    const [, close, name, , selfClose] = m;
    if (name === undefined) continue;
    if (close) {
      stack.pop();
      if (start >= 0 && stack.length === startDepth) return `${text.slice(start, token.lastIndex)}\n`;
      continue;
    }
    if (start < 0 && name === 'body' && stack[stack.length - 1] === owner) {
      start = text.lastIndexOf('\n', m.index) + 1; // keep the indentation of the first line
      if (text.slice(start, m.index).trim() !== '') start = m.index;
      startDepth = stack.length;
      if (selfClose) return `${text.slice(start, token.lastIndex)}\n`;
    }
    if (!selfClose) stack.push(name);
  }
  return null;
}

/** Languages whose PLCopenXML body is complete (IL exports as an empty ST body). */
const XML_LANGUAGES = new Set(['FBD', 'LD', 'CFC', 'SFC']);

/** Kinds whose content is only read with includeNonText. */
const NON_TEXT_KINDS = new Set([
  'textList', 'globalTextList', 'enumWithTextList', 'visualization', 'taskConfiguration', 'libraryManager',
]);

interface Content {
  suffix: string;
  text: string;
  nonText: boolean;
}

interface ShapedObject {
  contents: Content[];
  warning?: string;
  skipped: boolean;
}

function shapeObject(o: RawMirrorObject, base: string, includeNonText: boolean): ShapedObject {
  const contents: Content[] = [];
  const name = o.segments[o.segments.length - 1];
  let warning = o.error;
  let skipped = o.error !== undefined || (!includeNonText && NON_TEXT_KINDS.has(o.kind));

  if (o.declaration !== undefined || o.implementation !== undefined || o.language !== undefined) {
    let st = '';
    if (o.declaration !== undefined) st += `(*@mirror DECLARATION*)\n${block(o.declaration)}`;
    if (o.implementation !== undefined) {
      st += `(*@mirror IMPLEMENTATION*)\n${block(o.implementation)}`;
    } else if (o.language !== undefined) {
      const body = XML_LANGUAGES.has(o.language) && o.xml ? extractBody(o.xml, bodyOwner(o.kind, name)) : null;
      if (body !== null) {
        const suffix = '.plcopen.xml';
        st += `(*@mirror IMPLEMENTATION external=${base.split('/').pop()}${suffix}*)\n`;
        contents.push({ suffix, text: body, nonText: true });
      } else {
        st += `(*@mirror IMPLEMENTATION unsupported=${o.language}*)\n`;
        if (XML_LANGUAGES.has(o.language) && !warning) {
          warning = 'no implementation body in the PLCopenXML export';
          skipped = true;
        }
      }
    }
    contents.unshift({ suffix: '.st', text: st, nonText: false });
  }
  const json = (suffix: string, value: unknown): void => {
    contents.push({ suffix, text: stableJson(value), nonText: true });
  };
  if (o.textlist) json('.textlist.json', textListBody(o.textlist));
  if (o.visualization) json('.visu.json', visualizationBody(o.visualization, false));
  if (o.tasks !== undefined) json('.tasks.json', o.tasks);
  if (o.libraries) json('.libraries.json', { libraries: o.libraries });

  const kept = includeNonText ? contents : contents.filter((c) => !c.nonText);
  return { contents: kept, warning, skipped: skipped || kept.length !== contents.length };
}

/** File base path: '<owner folders>/<name>', accessors '<property>.get' / '.set'. */
function basePath(o: RawMirrorObject): string {
  const segs = o.segments.map(sanitizeSegment);
  if (o.kind === 'propertyAccessor' && segs.length > 1) {
    const accessor = segs.pop() as string;
    segs[segs.length - 1] += `.${accessor.toLowerCase()}`;
  }
  return segs.join('/');
}

export function objectPath(o: RawMirrorObject): string {
  return o.segments.join('/');
}

export interface BuildOptions {
  tool: string;
  codesysVersion: string;
  includeNonText: boolean;
  scopes?: string[];
}

/** Collected objects (in-scope ones only) -> mirror in memory. */
export function buildSnapshot(raw: RawMirror, opts: BuildOptions): MirrorSnapshot {
  const files = new Map<string, string>();
  const warnings: string[] = [];
  const taken = new Set([MANIFEST_FILE.toLowerCase()]);
  const objects: MirrorObject[] = [];
  for (const o of raw.objects) {
    if (!o.inScope) continue;
    // Names that differ only in case or in replaced characters would share a file.
    let base = basePath(o);
    let shaped = shapeObject(o, base, opts.includeNonText);
    if (shaped.contents.some((c) => taken.has((base + c.suffix).toLowerCase()))) {
      base += `~${o.guid.slice(0, 8)}`;
      shaped = shapeObject(o, base, opts.includeNonText);
    }
    if (shaped.warning) warnings.push(`${objectPath(o)}: ${shaped.warning}`);
    const entry: MirrorObject = {
      path: objectPath(o),
      kind: refineKind(o.kind, o.declaration),
      guid: o.guid,
      typeGuid: o.typeGuid,
      files: [],
    };
    if (o.language !== undefined) entry.language = o.language;
    if (shaped.skipped) entry.contentSkipped = true;
    for (const c of shaped.contents) {
      const file = base + c.suffix;
      taken.add(file.toLowerCase());
      files.set(file, c.text);
      entry.files.push({ file, sha256: sha256(c.text) });
    }
    objects.push(entry);
  }
  const manifest: MirrorManifest = {
    format: MIRROR_FORMAT,
    tool: opts.tool,
    codesysVersion: opts.codesysVersion,
    project: raw.project,
    objects,
  };
  if (opts.scopes?.length) manifest.scopes = opts.scopes;
  return { manifest, files, warnings };
}

export function isGlob(scope: string): boolean {
  return /[*?]/.test(scope);
}

/** Regex source for a glob scope: the matching objects and everything below them. */
export function scopeRegexSource(scope: string): string {
  return globToRegex(scope).source.replace(/\$$/, '(?:/.*)?$');
}

/** Matcher for a resolved scope (full tree path or glob); no scope = everything. */
export function scopeMatcher(scope: string | null | undefined): (path: string) => boolean {
  if (!scope) return () => true;
  if (isGlob(scope)) {
    const re = new RegExp(scopeRegexSource(scope), 'i');
    return (p) => re.test(p);
  }
  const s = scope.toLowerCase();
  return (p) => p.toLowerCase() === s || p.toLowerCase().startsWith(`${s}/`);
}

/** A plain scope may be shortened from the left ('Application/Utils'); must be unique among the paths. */
export function resolveScope(scope: string, paths: string[]): string {
  const clean = scope.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (isGlob(clean)) return clean;
  const s = clean.toLowerCase();
  const exact = paths.find((p) => p.toLowerCase() === s);
  if (exact) return exact;
  const hits = [...new Set(paths.filter((p) => p.toLowerCase().endsWith(`/${s}`)))];
  if (hits.length === 1) return hits[0];
  throw new Error(hits.length
    ? `Scope '${scope}' is ambiguous: ${hits.slice(0, 5).join(', ')}.`
    : `Scope '${scope}' not found in the mirror.`);
}
