/**
 * Text list tools (list_textlists, get_textlist, set_textlist): payload
 * encoding for the Python side and formatting of the RESULT_JSON replies
 * emitted by src/scripts/{list,get,set}_textlist(s).py.
 *
 * Rows travel to IronPython as base64(utf-8 JSON) instead of {KEY} string
 * literals: texts may contain quotes, newlines and accented characters.
 */

export interface TextListRowInput {
  id: string;
  text: string;
  translations?: Record<string, string>;
}

export interface SetTextListPayload {
  rows: TextListRowInput[];
  languages?: string[];
  languageTemplate?: string;
  mode: 'merge' | 'replace';
  overwriteTexts: boolean;
  fillMissingTranslations: boolean;
  dryRun: boolean;
}

export interface TextListSummary {
  name: string;
  path: string;
  languages: string[];
  rowCount: number;
  isGlobal: boolean;
}

export interface TextListContent {
  name: string;
  path: string;
  isGlobal: boolean;
  languages: string[];
  rows: Array<{ id: string; text: string; translations: Record<string, string> }>;
}

export interface SetTextListResult {
  path: string;
  created: boolean;
  dryRun: boolean;
  mode: string;
  saved: boolean;
  languages: string[];
  languagesAdded: string[];
  languagesRemoved: string[];
  added: string[];
  updated: Array<{ id: string; field: string; old: string; new: string }>;
  removed: string[];
  conflicts: Array<{ id: string; field: string; current: string; requested: string }>;
  unchanged: number;
  rowCount: number;
}

export function encodeTextListPayload(payload: SetTextListPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

export function formatTextListIndex(items: TextListSummary[]): string {
  if (items.length === 0) return 'No text lists found.';
  const lines = items.map((t) => {
    const langs = t.languages.length ? t.languages.join(', ') : 'no languages';
    return `- ${t.path} (${t.rowCount} row(s); ${langs})${t.isGlobal ? ' [global, read-only]' : ''}`;
  });
  return `${items.length} text list(s):\n${lines.join('\n')}`;
}

/** JSON body of get_textlist; also the content of a mirror's .textlist.json. */
export function textListBody(tl: TextListContent): Pick<TextListContent, 'languages' | 'rows'> {
  return { languages: tl.languages, rows: tl.rows };
}

export function formatTextList(tl: TextListContent): string {
  const header =
    `Text list ${tl.path}${tl.isGlobal ? ' [global, read-only]' : ''}: ` +
    `${tl.rows.length} row(s); languages: ${tl.languages.length ? tl.languages.join(', ') : 'none'}`;
  return `${header}\n${JSON.stringify(textListBody(tl), null, 2)}`;
}

export function formatSetTextListResult(r: SetTextListResult): string {
  const lines: string[] = [];
  const verb = r.dryRun ? 'DRY RUN (nothing changed)' : r.saved ? 'project saved' : 'no changes';
  lines.push(`Text list ${r.path} [${r.mode}${r.created ? ', created' : ''}] - ${verb}.`);
  lines.push(
    `Rows: ${r.added.length} added, ${r.updated.length} field update(s), ` +
    `${r.removed.length} removed, ${r.unchanged} unchanged, ${r.conflicts.length} conflict(s); total ${r.rowCount}.`
  );
  lines.push(`Languages: ${r.languages.length ? r.languages.join(', ') : 'none'}`);
  if (r.languagesAdded.length) lines.push(`Languages added: ${r.languagesAdded.join(', ')}`);
  if (r.languagesRemoved.length) lines.push(`Languages removed: ${r.languagesRemoved.join(', ')}`);
  if (r.added.length) lines.push(`Added ids: ${r.added.join(', ')}`);
  if (r.removed.length) lines.push(`Removed ids: ${r.removed.join(', ')}`);
  for (const u of r.updated) lines.push(`Updated [${u.id}].${u.field}: '${u.old}' -> '${u.new}'`);
  if (r.conflicts.length) {
    lines.push('Conflicts (not modified; set overwriteTexts=true to apply):');
    for (const c of r.conflicts) lines.push(`  [${c.id}].${c.field}: current '${c.current}', requested '${c.requested}'`);
  }
  return lines.join('\n');
}
