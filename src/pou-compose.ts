/**
 * create_or_replace_pou: validation of the request on the TS side (header
 * parsing, names, kinds) and formatting of the reply of
 * src/scripts/compose_pou.py.
 *
 * The declaration text is authoritative: the return type of a Function /
 * Method and the type of a Property come from their headers, not from
 * separate parameters, so the two can never disagree.
 */

export type PouType = 'Program' | 'FunctionBlock' | 'Function';
export type ChildKind = 'Method' | 'Property' | 'Action';

export interface AccessorText {
  declaration?: string;
  implementation?: string;
}

export interface ComposeChild {
  kind: ChildKind;
  name: string;
  declaration?: string;
  implementation?: string;
  /** Property only: texts to set, false = remove the accessor, omitted = keep / CODESYS default. */
  get?: AccessorText | false;
  set?: AccessorText | false;
  /** Property only: filled from the declaration header by validateCompose. */
  propertyType?: string;
}

export interface ComposePayload {
  parentPath: string;
  name: string;
  type: PouType;
  declaration: string;
  /** Omitted = keep the existing implementation (empty on create). */
  implementation?: string;
  /** Function only: filled from the declaration header by validateCompose (create_pou needs it). */
  returnType?: string;
  children: ComposeChild[];
  mode: 'create' | 'replace' | 'upsert';
  removeMissingChildren: boolean;
  dryRun: boolean;
}

export interface ComposeResult {
  dryRun: boolean;
  existed: boolean;
  typeChange: boolean;
  oldKind?: string | null;
  newKind: string;
  pouPath: string;
  created: string[];
  replaced: string[];
  kept: string[];
  removed: string[];
  carried: string[];
  dropped: string[];
  warnings: string[];
  backup?: string | null;
}

export const KIND_OF_TYPE: Record<PouType, string> = {
  Program: 'PROGRAM',
  FunctionBlock: 'FUNCTION_BLOCK',
  Function: 'FUNCTION',
};

const MODIFIERS = new Set(['PUBLIC', 'PRIVATE', 'PROTECTED', 'INTERNAL', 'ABSTRACT', 'FINAL']);
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface Header {
  keyword: string;
  name: string;
  /** Text after ':' on the header line (return / property type), without a trailing ';'. */
  type?: string;
}

/** Strip comments and pragmas so the header keyword is the first token. */
export function stripComments(s: string): string {
  return s
    .replace(/\(\*[\s\S]*?\*\)/g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/\{[^}]*\}/g, ' ');
}

export function parseHeader(decl: string): Header | null {
  const text = stripComments(decl.replace(/\r\n?/g, '\n')).trimStart();
  const firstLine = text.split('\n')[0] ?? '';
  const tokens = firstLine.match(/[A-Za-z_][A-Za-z0-9_]*|:/g) ?? [];
  const first = tokens[0];
  if (first === undefined) return null;
  const keyword = first.toUpperCase();
  let i = 1;
  while (i < tokens.length && MODIFIERS.has((tokens[i] ?? '').toUpperCase())) i++;
  const name = tokens[i];
  if (!name || name === ':') return null;
  const colon = firstLine.indexOf(':');
  let type: string | undefined;
  if (colon !== -1) {
    type = firstLine.slice(colon + 1).replace(/;\s*$/, '').trim() || undefined;
  }
  return { keyword, name, type };
}

function sameIdent(a: string, b: string): boolean {
  return a.toUpperCase() === b.toUpperCase();
}

/**
 * Returns an error message, or null. Fills propertyType of Property children
 * from their headers.
 */
export function validateCompose(p: ComposePayload): string | null {
  if (!IDENT.test(p.name)) return `'${p.name}' is not a valid IEC identifier.`;
  const h = parseHeader(p.declaration);
  const want = KIND_OF_TYPE[p.type];
  if (!h) return 'The declaration has no header (expected e.g. "FUNCTION_BLOCK FB_Name").';
  if (h.keyword !== want) return `type ${p.type} needs a declaration starting with ${want}, found ${h.keyword}.`;
  if (!sameIdent(h.name, p.name)) return `The declaration header names '${h.name}', but name is '${p.name}'.`;
  if (p.type === 'Function' && !h.type) return 'A FUNCTION declaration needs a return type ("FUNCTION F : INT").';
  if (p.type === 'Function' && p.children.length > 0) return 'A FUNCTION cannot have methods, properties or actions.';
  if (p.type === 'Function') p.returnType = h.type;

  const seen = new Set<string>();
  for (const c of p.children) {
    const label = `${c.kind} '${c.name}'`;
    if (!IDENT.test(c.name)) return `${label}: not a valid IEC identifier.`;
    const key = c.name.toUpperCase();
    if (seen.has(key)) return `${label}: listed twice.`;
    seen.add(key);
    if (c.kind === 'Action') {
      if (c.declaration !== undefined) return `${label}: actions have no declaration.`;
      if (c.get !== undefined || c.set !== undefined) return `${label}: get/set are for properties only.`;
      continue;
    }
    if (c.declaration === undefined) return `${label}: declaration is required.`;
    const ch = parseHeader(c.declaration);
    const kw = c.kind === 'Method' ? 'METHOD' : 'PROPERTY';
    if (!ch || ch.keyword !== kw) return `${label}: the declaration must start with ${kw}.`;
    if (!sameIdent(ch.name, c.name)) return `${label}: the declaration header names '${ch.name}'.`;
    if (c.kind === 'Method') {
      if (c.get !== undefined || c.set !== undefined) return `${label}: get/set are for properties only.`;
      continue;
    }
    if (!ch.type) return `${label}: the declaration needs a type ("PROPERTY ${c.name} : INT").`;
    if (c.get === false && c.set === false) return `${label}: a property needs at least one accessor.`;
    c.propertyType = ch.type;
  }
  return null;
}

function list(label: string, items: string[]): string | null {
  return items.length ? `${label}: ${items.join(', ')}` : null;
}

export function formatComposeResult(r: ComposeResult): string {
  const lines: string[] = [];
  const what = r.typeChange
    ? `re-created as ${r.newKind} (was ${r.oldKind})`
    : r.existed ? 'replaced' : `created (${r.newKind})`;
  lines.push(r.dryRun ? `Dry run for ${r.pouPath}: would be ${what}; nothing changed.` : `${r.pouPath} ${what}. Project saved.`);
  for (const l of [
    list('Created', r.created),
    list('Replaced', r.replaced),
    list('Carried over', r.carried),
    list('Kept unchanged', r.kept),
    list('Removed', r.removed),
    list('Dropped (kept in the backup)', r.dropped),
  ]) if (l) lines.push(l);
  if (r.backup) lines.push(`Backup: ${r.backup}`);
  for (const w of r.warnings) lines.push(`Warning: ${w}`);
  return lines.join('\n');
}
