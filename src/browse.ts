/**
 * browse_project: glob matching and tree formatting for the flat node list
 * of src/scripts/browse_project.py.
 */

export interface BrowseNode {
  /** Path relative to the browse root, '/'-separated. */
  path: string;
  name: string;
  kind: string;
  /** 1 = direct child of the root. */
  depth: number;
}

/** '*' = any characters within one segment, '**' = any number of segments, '?' = one character. Case-insensitive. */
export function globToRegex(glob: string): RegExp {
  const segs = glob.replace(/\\/g, '/').split('/').filter(Boolean);
  let re = '';
  segs.forEach((seg, i) => {
    const last = i === segs.length - 1;
    if (seg === '**') {
      re += last ? '.*' : '(?:[^/]+/)*';
      return;
    }
    const part = seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
    re += part + (last ? '' : '/');
  });
  return new RegExp(`^${re}$`, 'i');
}

export interface BrowseOptions {
  glob?: string;
  maxResults: number;
  /** With glob: also list the members (descendants) of each matched object. */
  includeMembers?: boolean;
}

export function formatBrowse(root: string, nodes: BrowseNode[], o: BrowseOptions): string {
  if (o.glob) {
    const re = globToRegex(o.glob);
    const matched = nodes.filter((n) => re.test(n.path));
    const hits = o.includeMembers
      ? nodes.filter((n) => matched.some((m) => n.path === m.path || n.path.startsWith(`${m.path}/`)))
      : matched;
    if (hits.length === 0) return `No object under ${root} matches '${o.glob}' (${nodes.length} object(s) searched).`;
    const shown = hits.slice(0, o.maxResults);
    const more = hits.length > shown.length ? `\n... ${hits.length - shown.length} more (raise maxResults or narrow the pattern)` : '';
    const extra = hits.length - matched.length;
    return `${matched.length} object(s) under ${root} match '${o.glob}'${extra > 0 ? ` (+${extra} member(s))` : ''}:\n${shown.map((n) => `${n.path} (${n.kind})`).join('\n')}${more}`;
  }
  if (nodes.length === 0) return `${root} has no child objects.`;
  const shown = nodes.slice(0, o.maxResults);
  const more = nodes.length > shown.length ? `\n... ${nodes.length - shown.length} more object(s) (raise maxResults, lower maxDepth or use rootPath)` : '';
  return `${root}:\n${shown.map((n) => `${'  '.repeat(n.depth - 1)}- ${n.name} (${n.kind})`).join('\n')}${more}`;
}
