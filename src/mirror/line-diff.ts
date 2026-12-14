/**
 * Myers line diff with multi-hunk unified output, for whole files.
 * (replace_in_pou keeps its own single-hunk unifiedDiff in pou-edit.ts.)
 */

export interface LineOp {
  t: ' ' | '-' | '+';
  s: string;
}

/** Above this edit distance the changed middle part is shown as "all old, then all new". */
const MAX_EDIT_DISTANCE = 2000;

/** Lines without the trailing newline; CRLF and lone CR count as LF. '' = no lines. */
export function splitLines(text: string): string[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function myers(a: string[], b: string[]): LineOp[] {
  const n = a.length;
  const m = b.length;
  const replaceAll = (): LineOp[] => [
    ...a.map((s): LineOp => ({ t: '-', s })),
    ...b.map((s): LineOp => ({ t: '+', s })),
  ];
  if (n === 0 || m === 0) return replaceAll();

  const limit = Math.min(n + m, MAX_EDIT_DISTANCE);
  const off = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = []; // trace[d] = v[-d..d] before step d
  let found = -1;
  for (let d = 0; d <= limit && found < 0; d++) {
    trace.push(v.slice(off - d, off + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
  }
  if (found < 0) return replaceAll();

  const ops: LineOp[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const row = trace[d];
    const at = (k: number): number => row[k + d];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { ops.push({ t: ' ', s: a[x - 1] }); x--; y--; }
    if (x > prevX) { ops.push({ t: '-', s: a[x - 1] }); x--; } else { ops.push({ t: '+', s: b[y - 1] }); y--; }
  }
  while (x > 0 && y > 0) { ops.push({ t: ' ', s: a[x - 1] }); x--; y--; }
  return ops.reverse();
}

/** Full edit script between two texts (equal lines included). */
export function diffLines(oldText: string, newText: string): LineOp[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  return [
    ...a.slice(0, pre).map((s): LineOp => ({ t: ' ', s })),
    ...myers(a.slice(pre, a.length - suf), b.slice(pre, b.length - suf)),
    ...a.slice(a.length - suf).map((s): LineOp => ({ t: ' ', s })),
  ];
}

export interface UnifiedOptions {
  /** Unchanged lines around a change (default 2). */
  context?: number;
  /** Output lines before the cut-off (default: no limit). */
  maxLines?: number;
}

/** Cut a list of output lines and say how much is missing. */
export function cutLines(lines: string[], maxLines: number): string[] {
  if (lines.length <= maxLines) return lines;
  return [...lines.slice(0, maxLines), `... diff truncated (${lines.length - maxLines} more line(s))`];
}

/** Unified diff with as many hunks as needed; [] for equal texts. */
export function unifiedHunks(oldText: string, newText: string, opts: UnifiedOptions = {}): string[] {
  const context = opts.context ?? 2;
  const ops = diffLines(oldText, newText);
  const ranges: Array<[number, number]> = [];
  ops.forEach((op, i) => {
    if (op.t === ' ') return;
    const from = Math.max(0, i - context);
    const to = Math.min(ops.length, i + context + 1);
    const last = ranges[ranges.length - 1];
    if (last && from <= last[1]) last[1] = to;
    else ranges.push([from, to]);
  });

  const out: string[] = [];
  let i = 0;
  let lineA = 0;
  let lineB = 0;
  for (const [from, to] of ranges) {
    for (; i < from; i++) { lineA++; lineB++; } // only equal lines between hunks
    const hunk = ops.slice(from, to);
    const lenA = hunk.filter((o) => o.t !== '+').length;
    const lenB = hunk.filter((o) => o.t !== '-').length;
    // An empty side names the line before it, like diff -u.
    out.push(`@@ -${lenA ? lineA + 1 : lineA},${lenA} +${lenB ? lineB + 1 : lineB},${lenB} @@`);
    for (const o of hunk) out.push(`${o.t}${o.s}`);
    lineA += lenA;
    lineB += lenB;
    i = to;
  }
  return opts.maxLines === undefined ? out : cutLines(out, opts.maxLines);
}
