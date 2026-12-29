/**
 * Reply text of read_variable (0.24.0: arrays, ranges and structures,
 * dev/SPEC_RELIABILITY.md step 2, T1-T4).
 */

export interface ReadVariableElement {
  path: string;
  type: string;
  value: string;
}

export interface ReadVariableResult {
  variable: string;
  value: string | null;
  type: string | null;
  raw: string | null;
  application: string;
  /** Set for an array / range / structure: 'GVL.a[3..7]: 5 value(s) of ARRAY [0..9] OF INT'. */
  header?: string;
  elements?: ReadVariableElement[];
  /** Number of elementary values in total; null when unknown. */
  total?: number | null;
}

export function formatReadVariable(r: ReadVariableResult): string {
  if (!r.elements) {
    return `${r.variable} = ${r.value ?? 'N/A'} (${r.type ?? 'unknown'})`;
  }
  const lines = [r.header ?? r.variable];
  for (const e of r.elements) lines.push(`${e.path} = ${e.value} (${e.type})`);
  const shown = r.elements.length;
  if (r.total == null) {
    lines.push(`${shown} value(s) shown; the total is unknown.`);
  } else if (r.total > shown) {
    const more = `${r.total - shown} more value(s) not shown (${r.total} in total, the limit is ${shown}).`;
    // A whole program or GVL ('PLC_PRG'): no range on it, read its variables by path.
    lines.push(r.variable.includes('.')
      ? `${more} Read the rest with a range, e.g. '${r.variable.replace(/\[[^\]]*\]$/, '')}[a..b]'.`
      : `${more} Read the rest by variable path, e.g. '${r.variable}.<name>' (arrays with a range).`);
  }
  return lines.join('\n');
}
