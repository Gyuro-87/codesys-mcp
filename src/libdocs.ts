/**
 * search_libraries / get_library_info: ranking and formatting of the results
 * of src/scripts/search_libraries.py and library_info.py.
 */

export interface LibHit {
  library: string;
  namespace?: string;
  direct?: boolean;
  company?: string;
}

export interface LibVar {
  name: string;
  type: string | null;
  comment: string;
  initial: string | null;
  hidden: boolean;
}

export interface LibElement {
  name: string;
  kind?: string;
  library?: string;
  namespace?: string;
  folder?: string;
  summary: string;
  hidden?: boolean;
  comment?: string;
  inputs?: LibVar[];
  outputs?: LibVar[];
  inouts?: LibVar[];
  locals?: LibVar[];
  attributes?: string[];
  members?: Array<{ name: string; kind: string; summary: string; hidden: boolean }>;
}

export interface SearchResult {
  scope: 'referenced' | 'installed';
  query: string;
  libraries: LibHit[];
  elements: LibElement[];
  truncated: boolean;
}

export interface LibraryInfoResult {
  source: 'language model' | 'library browser';
  library: string;
  namespace?: string;
  element?: LibElement;
  elements?: LibElement[];
}

const KEYWORD: Record<string, string> = {
  FunctionBlock: 'FUNCTION_BLOCK',
  Function: 'FUNCTION',
  Program: 'PROGRAM',
  Method: 'METHOD',
  Property: 'PROPERTY',
  Interface: 'INTERFACE',
  Action: 'ACTION',
};

/** Exact name first, then prefix, then substring; alphabetical within a rank. */
export function rankByName<T extends { name: string }>(items: T[], query: string): T[] {
  const q = query.toLowerCase();
  const rank = (n: string) => (n.toLowerCase() === q ? 0 : n.toLowerCase().startsWith(q) ? 1 : 2);
  return [...items].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}

/**
 * CODESYS documentation comments are reStructuredText: turn the directives
 * into plain headings, drop images, trim the one-space indent CODESYS adds.
 */
export function cleanDoc(comment: string): string {
  const out: string[] = [];
  for (const raw of comment.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.replace(/\s+$/, '');
    const t = line.trim();
    if (/^\.\.\s+image::/.test(t)) continue;
    if (/^\.\.\s+code-block::/.test(t)) { out.push('Example:'); continue; }
    if (/^\.\.\s+cds:ranges::/.test(t)) { out.push('Value ranges:'); continue; }
    out.push(line.startsWith(' ') ? line.slice(1) : line);
  }
  return literals(out.join('\n').replace(/\n{3,}/g, '\n\n').trim());
}

/** rst inline literal ``x`` -> `x`. */
function literals(s: string): string {
  return s.replace(/``([^`]+)``/g, '`$1`');
}

/** Variable comment on one line: rst line blocks ("| a", "| b") joined with " / ". */
export function oneLine(s: string): string {
  return literals(
    s.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim().replace(/^\|\s?/, '')).filter(Boolean).join(' / ')
  ).replace(/\s+/g, ' ').trim();
}

export function formatSearch(r: SearchResult, maxResults: number): string {
  const lines: string[] = [];
  const where = r.scope === 'referenced' ? 'libraries loaded for the project' : 'installed libraries (newest versions)';
  const libs = [...r.libraries].sort((a, b) => Number(!!b.direct) - Number(!!a.direct) || a.library.localeCompare(b.library));
  const elems = rankByName(r.elements, r.query);
  if (!libs.length && !elems.length) return `Nothing matches '${r.query}' in the ${where}.`;
  if (libs.length) {
    lines.push(`Libraries matching '${r.query}' (${where}):`);
    for (const l of libs.slice(0, maxResults)) {
      const tags = [l.namespace && `namespace ${l.namespace}`, l.direct === true && 'referenced', l.direct === false && 'dependency', l.company]
        .filter(Boolean).join(', ');
      lines.push(`- ${l.library}${tags ? ` (${tags})` : ''}`);
    }
    if (libs.length > maxResults) lines.push(`... ${libs.length - maxResults} more`);
  }
  if (elems.length) {
    if (lines.length) lines.push('');
    lines.push(`Elements matching '${r.query}' (${where}):`);
    for (const e of elems.slice(0, maxResults)) {
      const kind = e.kind ? `${KEYWORD[e.kind] ?? e.kind} ` : '';
      const ns = e.namespace ? ` [${e.namespace}.${e.name}]` : '';
      lines.push(`- ${kind}${e.name}  (${e.library ?? '?'})${ns}${e.summary ? ` - ${e.summary}` : ''}`);
    }
    if (elems.length > maxResults || r.truncated) lines.push(`... more hits${r.truncated ? ' (search stopped at its limit)' : ''}; narrow the query`);
  }
  if (r.scope === 'referenced') lines.push('\nDetails: get_library_info(libraryName, element).');
  return lines.join('\n');
}

function varBlock(title: string, vars: LibVar[] | undefined, showHidden: boolean): string[] {
  const vs = (vars ?? []).filter((v) => showHidden || !v.hidden);
  if (!vs.length) return [];
  const out = [title];
  for (const v of vs) {
    const init = v.initial ? ` := ${v.initial}` : '';
    const com = v.comment.trim() ? `  // ${oneLine(v.comment)}` : '';
    out.push(`    ${v.name} : ${v.type ?? '?'}${init};${com}`);
  }
  out.push('END_VAR');
  return out;
}

export function formatLibraryInfo(r: LibraryInfoResult, showHidden = false): string {
  const src = r.source === 'library browser'
    ? '\n(Not loaded for this project: names and comments only. add_library makes the full signature available.)'
    : '';
  if (r.element) {
    const e = r.element;
    const lines: string[] = [];
    const kw = e.kind ? KEYWORD[e.kind] ?? e.kind : 'ELEMENT';
    // A function's (or method's) return value is the output named like the element: show it in the header.
    const ret = e.kind === 'Function' || e.kind === 'Method'
      ? (e.outputs ?? []).find((v) => v.name.toUpperCase() === e.name.toUpperCase())
      : undefined;
    const outputs = ret ? (e.outputs ?? []).filter((v) => v !== ret) : e.outputs;
    lines.push(`${kw} ${e.name}${ret ? ` : ${ret.type ?? '?'}` : ''}    (${r.library}${r.namespace ? `, namespace ${r.namespace}` : ''})`);
    if (e.attributes?.length) lines.push(`Attributes: ${e.attributes.join(', ')}`);
    const doc = cleanDoc(e.comment ?? '');
    if (doc) lines.push('', doc);
    const blocks = [
      ...varBlock('VAR_INPUT', e.inputs, showHidden),
      ...varBlock('VAR_OUTPUT', outputs, showHidden),
      ...varBlock('VAR_IN_OUT', e.inouts, showHidden),
      ...(showHidden ? varBlock('VAR  (internal)', e.locals, true) : []),
    ];
    if (blocks.length) lines.push('', ...blocks);
    const members = (e.members ?? []).filter((m) => showHidden || !m.hidden);
    if (members.length) {
      lines.push('', 'Members:');
      for (const m of members) lines.push(`- ${KEYWORD[m.kind] ?? m.kind} ${m.name}${m.summary ? ` - ${m.summary}` : ''}`);
    }
    return lines.join('\n') + src;
  }
  const elems = [...(r.elements ?? [])].sort((a, b) => (a.kind ?? '').localeCompare(b.kind ?? '') || a.name.localeCompare(b.name));
  const lines = [`${r.library}${r.namespace ? ` (namespace ${r.namespace})` : ''}: ${elems.length} element(s)`];
  let group = '\u0000';
  for (const e of elems) {
    const g = e.kind ?? e.folder ?? '';
    if (g !== group) {
      group = g;
      lines.push('', `${KEYWORD[g] ?? (g || 'Elements')}:`);
    }
    lines.push(`- ${e.name}${e.summary ? ` - ${e.summary}` : ''}`);
  }
  lines.push('', 'Details of one element: get_library_info(libraryName, element).');
  return lines.join('\n') + src;
}
