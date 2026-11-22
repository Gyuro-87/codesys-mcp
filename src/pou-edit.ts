/**
 * get_pou_code / replace_in_pou: text logic on the TS side.
 *
 * read_pou_text.py returns the exact section texts with a SHA-256 hash; the
 * edits are matched and applied here (unit-testable), and write_pou_text.py
 * writes the result only if the hashes still match (no lost IDE edits).
 *
 * Matching runs on LF-normalised text; the result is written back with the
 * section's own newline style (CODESYS documents normally use CRLF). Line
 * numbers are 1-based and per section, as in compile messages.
 */

export type SectionName = 'declaration' | 'implementation';
export const SECTION_NAMES: SectionName[] = ['declaration', 'implementation'];

export interface SectionText {
  text: string;
  hash: string;
}

export interface PouTextEntry {
  path: string;
  name: string;
  type: string;
  declaration: SectionText | null;
  implementation: SectionText | null;
}

export interface PouTextResult extends PouTextEntry {
  children: PouTextEntry[];
}

export interface PouEdit {
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}

export interface EditChange {
  index: number;
  section: SectionName;
  count: number;
  /** 1-based line range of the first replacement in the edited text. */
  startLine: number;
  endLine: number;
}

export type ApplyResult =
  | { ok: true; texts: Partial<Record<SectionName, string>>; changes: EditChange[] }
  | { ok: false; error: string };

export function toLf(s: string): string {
  return s.replace(/\r\n?/g, '\n');
}

export function newlineOf(s: string): string {
  return s.includes('\r\n') ? '\r\n' : '\n';
}

export function encodePayload(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function lineAt(text: string, offset: number): number {
  let n = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function findAll(text: string, needle: string): number[] {
  const out: number[] = [];
  let i = text.indexOf(needle);
  while (i !== -1) {
    out.push(i);
    i = text.indexOf(needle, i + needle.length);
  }
  return out;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Line numbers of matches that differ from oldText only in whitespace. */
function looseMatchLines(text: string, oldText: string): number[] {
  const tokens = oldText.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const re = new RegExp(tokens.map(escapeRegex).join('\\s+'), 'g');
  const lines: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    lines.push(lineAt(text, m.index));
    if (m[0].length === 0) re.lastIndex++;
  }
  return lines;
}

/**
 * Apply edits in order, all-or-nothing. `sections` holds the current texts
 * (null = the object has no such section). With `only`, edits look in that
 * section; without it, each oldText must be unique across both sections
 * (replaceAll replaces in both).
 */
export function applyEdits(
  sections: Record<SectionName, string | null>,
  edits: PouEdit[],
  only?: SectionName
): ApplyResult {
  const work: Partial<Record<SectionName, string>> = {};
  const names = only ? [only] : SECTION_NAMES;
  for (const n of names) {
    const t = sections[n];
    if (t !== null && t !== undefined) work[n] = toLf(t);
  }
  if (Object.keys(work).length === 0) {
    return { ok: false, error: only ? `The object has no textual ${only}.` : 'The object has no textual declaration or implementation.' };
  }

  const changes: EditChange[] = [];
  for (let i = 0; i < edits.length; i++) {
    const oldText = toLf(edits[i].oldText);
    const newText = toLf(edits[i].newText);
    const label = `Edit ${i + 1}`;
    if (oldText.length === 0) {
      // Only allowed to fill an empty section (nothing to anchor on).
      const target = only ?? (work.implementation !== undefined && work.implementation.trim() === '' ? 'implementation' : undefined);
      if (!target || work[target] === undefined || work[target]!.trim() !== '') {
        return { ok: false, error: `${label}: oldText is empty; that is only allowed to fill an empty section (give section).` };
      }
      work[target] = newText;
      changes.push({ index: i + 1, section: target, count: 1, startLine: 1, endLine: Math.max(1, newText.replace(/\n$/, '').split('\n').length) });
      continue;
    }

    const hits: Array<{ section: SectionName; offsets: number[] }> = [];
    for (const n of names) {
      if (work[n] === undefined) continue;
      const offsets = findAll(work[n]!, oldText);
      if (offsets.length) hits.push({ section: n, offsets });
    }
    const total = hits.reduce((a, h) => a + h.offsets.length, 0);

    if (total === 0) {
      const hints: string[] = [];
      for (const n of names) {
        if (work[n] === undefined) continue;
        const lines = looseMatchLines(work[n]!, oldText);
        if (lines.length) hints.push(`${n} line(s) ${lines.join(', ')}`);
      }
      const hint = hints.length
        ? ` Found ignoring whitespace in ${hints.join('; ')}; copy the text exactly (without line-number prefixes).`
        : '';
      return { ok: false, error: `${label}: oldText not found${only ? ` in the ${only}` : ''}.${hint}` };
    }
    if (total > 1 && !edits[i].replaceAll) {
      const where = hits
        .map((h) => `${h.section} line(s) ${h.offsets.map((o) => lineAt(work[h.section]!, o)).join(', ')}`)
        .join('; ');
      return {
        ok: false,
        error: `${label}: oldText matches ${total} times (${where}). Add surrounding text to make it unique, or set replaceAll.`,
      };
    }

    for (const h of hits) {
      const before = work[h.section]!;
      const first = h.offsets[0];
      work[h.section] = edits[i].replaceAll ? before.split(oldText).join(newText) : before.slice(0, first) + newText + before.slice(first + oldText.length);
      const startLine = lineAt(before, first);
      const body = newText.endsWith('\n') ? newText.slice(0, -1) : newText;
      const endLine = startLine + Math.max(0, body.split('\n').length - 1);
      changes.push({ index: i + 1, section: h.section, count: h.offsets.length, startLine, endLine });
    }
  }

  const texts: Partial<Record<SectionName, string>> = {};
  for (const n of names) {
    const orig = sections[n];
    if (orig === null || orig === undefined || work[n] === undefined) continue;
    if (work[n] !== toLf(orig)) texts[n] = work[n]!.split('\n').join(newlineOf(orig));
  }
  return { ok: true, texts, changes };
}

/**
 * Minimal unified diff of two texts (line based). Common prefix and suffix
 * are trimmed first, so the LCS runs only over the changed middle - edits are
 * local, which keeps this cheap even for long POUs.
 */
export function unifiedDiff(oldText: string, newText: string, context = 2, maxLines = 80): string {
  const a = toLf(oldText).split('\n');
  const b = toLf(newText).split('\n');
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);
  if (am.length === 0 && bm.length === 0) return '';

  type Op = { t: ' ' | '-' | '+'; s: string; ai: number; bi: number };
  const ops: Op[] = [];
  if (am.length * bm.length > 4_000_000) {
    am.forEach((s, k) => ops.push({ t: '-', s, ai: pre + k, bi: -1 }));
    bm.forEach((s, k) => ops.push({ t: '+', s, ai: -1, bi: pre + k }));
  } else {
    const n = am.length, m = bm.length;
    const L: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let x = n - 1; x >= 0; x--)
      for (let y = m - 1; y >= 0; y--)
        L[x][y] = am[x] === bm[y] ? L[x + 1][y + 1] + 1 : Math.max(L[x + 1][y], L[x][y + 1]);
    let x = 0, y = 0;
    while (x < n || y < m) {
      if (x < n && y < m && am[x] === bm[y]) { ops.push({ t: ' ', s: am[x], ai: pre + x, bi: pre + y }); x++; y++; }
      else if (x < n && (y >= m || L[x + 1][y] >= L[x][y + 1])) { ops.push({ t: '-', s: am[x], ai: pre + x, bi: -1 }); x++; }
      else { ops.push({ t: '+', s: bm[y], ai: -1, bi: pre + y }); y++; }
    }
  }

  const head = a.slice(Math.max(0, pre - context), pre);
  const tail = a.slice(a.length - suf, Math.min(a.length, a.length - suf + context));
  const startA = pre - head.length + 1;
  const startB = pre - head.length + 1;
  const lenA = head.length + am.length + tail.length;
  const lenB = head.length + bm.length + tail.length;
  const out = [`@@ -${startA},${lenA} +${startB},${lenB} @@`];
  head.forEach((s) => out.push(` ${s}`));
  ops.forEach((o) => out.push(`${o.t}${o.s}`));
  tail.forEach((s) => out.push(` ${s}`));
  if (out.length > maxLines) {
    const cut = out.length - maxLines;
    return `${out.slice(0, maxLines).join('\n')}\n... diff truncated (${cut} more line(s))`;
  }
  return out.join('\n');
}

export interface GetPouCodeOptions {
  section: SectionName | 'both';
  startLine?: number;
  endLine?: number;
  lineNumbers: boolean;
}

function formatSection(name: SectionName, text: string, o: GetPouCodeOptions): string {
  const lines = toLf(text).split('\n');
  const total = text.length === 0 ? 0 : lines.length;
  const from = Math.max(1, o.startLine ?? 1);
  const to = Math.min(total, o.endLine ?? total);
  const limited = from > 1 || to < total;
  const header = `// ----- ${name === 'declaration' ? 'Declaration' : 'Implementation'} (${limited ? `lines ${from}-${to} of ${total}` : `${total} line(s)`}) -----`;
  if (total === 0) return `${header}\n(empty)`;
  if (from > to) return `${header}\n(no lines in range)`;
  const width = String(to).length;
  const body = lines
    .slice(from - 1, to)
    .map((l, k) => (o.lineNumbers ? `${String(from + k).padStart(width, ' ')}| ${l}` : l))
    .join('\n');
  return `${header}\n${body}`;
}

function formatEntry(e: PouTextEntry, o: GetPouCodeOptions): string {
  const parts = [`=== ${e.path} (${e.type}) ===`];
  const names = o.section === 'both' ? SECTION_NAMES : [o.section];
  let any = false;
  for (const n of names) {
    const s = e[n];
    if (s) { parts.push(formatSection(n, s.text, o)); any = true; }
  }
  if (!any) parts.push(`(no textual ${o.section === 'both' ? 'part' : o.section})`);
  return parts.join('\n');
}

export function formatPouCode(r: PouTextResult, o: GetPouCodeOptions): string {
  const blocks = [formatEntry(r, o), ...r.children.map((c) => formatEntry(c, o))];
  const note = o.lineNumbers ? '\n\n(Line-number prefixes "N| " are not part of the code.)' : '';
  return blocks.join('\n\n') + note;
}

export function formatReplaceResult(
  path: string,
  changes: EditChange[],
  diffs: Partial<Record<SectionName, string>>,
  dryRun: boolean,
  saved: boolean
): string {
  const lines: string[] = [];
  lines.push(dryRun ? `Dry run for ${path}: nothing written.` : `Replaced in ${path}.${saved ? ' Project saved.' : ''}`);
  for (const c of changes) {
    const range = c.startLine === c.endLine ? `line ${c.startLine}` : `lines ${c.startLine}-${c.endLine}`;
    lines.push(`- edit ${c.index}: ${c.section}, ${range}${c.count > 1 ? ` (${c.count} replacements)` : ''}`);
  }
  for (const n of SECTION_NAMES) {
    if (diffs[n]) lines.push(`\n--- ${n}\n${diffs[n]}`);
  }
  return lines.join('\n');
}
