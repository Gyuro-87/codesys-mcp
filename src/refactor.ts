/**
 * rename_object (updateReferences) / rename_variable: reply formatting for
 * src/scripts/refactor_rename.py (CODESYS refactoring service, no dialog).
 */

export interface RefactorResult {
  kind: 'object' | 'variable';
  rename: string;
  dryRun: boolean;
  affected: string[];
  modified?: string[];
  taskCalls: string[];
  /** Task calls the CODESYS refactoring had already updated itself. */
  taskCallsByRefactoring?: string[];
  warning?: string | null;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function checkIdentifier(name: string): string | null {
  if (!IDENT.test(name)) return `'${name}' is not a valid IEC identifier.`;
  if (/__/.test(name)) return `'${name}' contains '__', which IEC 61131-3 does not allow in identifiers.`;
  return null;
}

export function formatRefactorResult(r: RefactorResult): string {
  const lines: string[] = [];
  if (r.dryRun) {
    lines.push(`Dry run: ${r.rename} would change ${r.affected.length} object(s); nothing changed.`);
    for (const a of r.affected) lines.push(`- ${a}`);
    if (r.taskCalls.length) lines.push(`Task calls to update: ${r.taskCalls.join(', ')}`);
    return lines.join('\n');
  }
  const mod = r.modified ?? [];
  lines.push(`Renamed ${r.rename} with the CODESYS refactoring: ${mod.length} object(s) changed. Project saved.`);
  for (const m of mod) lines.push(`- ${m}`);
  if (r.taskCalls.length) lines.push(`Task calls updated by the tool: ${r.taskCalls.join(', ')}`);
  if (r.taskCallsByRefactoring?.length) lines.push(`Task calls already updated by the refactoring: ${r.taskCallsByRefactoring.join(', ')}`);
  if (r.warning) lines.push(`Warning: ${r.warning}`);
  lines.push('Compile recommended (get_compile_messages or compile_project).');
  return lines.join('\n');
}
