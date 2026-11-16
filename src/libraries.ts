/**
 * Formatting of the list_project_libraries result (src/scripts/list_project_libraries.py).
 *
 * Library references live in the `references` property of each Library
 * Manager object, not in its children. A project can hold several Library
 * Managers (one per application plus one at the project root), so every
 * entry carries the path of the object that owns its manager.
 */

export interface LibraryReference {
  /** Owner path of the Library Manager, e.g. 'Device/Plc Logic/Application', or '(project)'. */
  library_manager: string;
  /** Reference name as CODESYS shows it ('#Standard' for a placeholder). */
  name: string;
  namespace?: string | null;
  /** Effective resolution, e.g. 'Standard, 3.5.18.0 (System)'. */
  resolution?: string | null;
  placeholder?: boolean;
  placeholder_name?: string;
  redirected?: boolean;
  optional?: boolean;
  title?: string;
  version?: string;
  company?: string;
}

function formatReference(lib: LibraryReference): string {
  let line = `- ${lib.title ?? lib.name}`;
  if (lib.version) line += ` ${lib.version}`;
  if (lib.company) line += ` (${lib.company})`;
  if (!lib.version && lib.resolution) line += ` [${lib.resolution}]`;
  const notes: string[] = [];
  if (lib.placeholder) notes.push(`placeholder ${lib.placeholder_name ?? lib.name}`);
  if (lib.namespace) notes.push(`namespace ${lib.namespace}`);
  if (lib.redirected) notes.push('redirected');
  if (lib.optional) notes.push('optional');
  if (notes.length) line += ` - ${notes.join(', ')}`;
  return line;
}

export function formatLibraryList(managers: number, libraries: LibraryReference[]): string {
  if (managers === 0) return 'No Library Manager found in the project.';
  if (libraries.length === 0) return `${managers} Library Manager(s) found, but no library references.`;
  const groups = new Map<string, LibraryReference[]>();
  for (const lib of libraries) {
    const key = lib.library_manager || '(project)';
    const list = groups.get(key);
    if (list) list.push(lib);
    else groups.set(key, [lib]);
  }
  const sections = [...groups.entries()].map(
    ([owner, libs]) => `Library Manager in ${owner} (${libs.length}):\n${libs.map(formatReference).join('\n')}`
  );
  return `${libraries.length} library reference(s) in ${managers} Library Manager(s).\n\n${sections.join('\n\n')}`;
}
