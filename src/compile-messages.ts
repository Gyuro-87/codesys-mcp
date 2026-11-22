/**
 * Parsing and formatting of the compile-message blocks emitted by
 * src/scripts/_message_store.py (emit_compile_messages):
 *
 *     ### COMPILE_MESSAGES_START ###  [ {severity, text, object?, line?, column?, section?, ...} ]  ### COMPILE_MESSAGES_END ###
 *     ### COMPILE_META_START ###      { categories_scanned, build_category_read } ### COMPILE_META_END ###
 *
 * The meta block is what separates "0 errors, 0 warnings" from "could not
 * read the Build category" - before 0.6.4 both looked identical.
 */

export interface CompileMessage {
  severity: string;
  text: string;
  /** Path of the POU / GVL / DUT, e.g. 'Device/Plc Logic/Application/PLC_PRG'. */
  object?: string;
  /** 1-based line within the section, from CODESYS position_text. */
  line?: number;
  /** 1-based column (position_text column + position_offset). */
  column?: number;
  /** 'Impl' or 'Decl' as CODESYS names it. */
  section?: string;
  /** Raw CODESYS position text, e.g. 'Line 9, Column 1 (Impl)'. */
  position?: string;
  code?: string;
  category?: string;
}

export interface CompileMeta {
  categories_scanned: string[];
  build_category_read: boolean;
  /** compile_project only (set server-side): two consecutive re-reads agreed before the limit. */
  settled?: boolean;
  settle_ms?: number;
}

export interface CompileSummary {
  /** Both blocks present and parsed. */
  parsed: boolean;
  /** The Build category was read, so the counts are trustworthy. */
  reliable: boolean;
  messages: CompileMessage[];
  errors: CompileMessage[];
  warnings: CompileMessage[];
  meta?: CompileMeta;
}

function extractBlock<T>(output: string, start: string, end: string): T | undefined {
  const s = output.lastIndexOf(start);
  if (s === -1) return undefined;
  const e = output.indexOf(end, s + start.length);
  if (e === -1) return undefined;
  try {
    return JSON.parse(output.slice(s + start.length, e).trim()) as T;
  } catch {
    return undefined;
  }
}

export function parseCompileOutput(output: string): CompileSummary {
  const messages = extractBlock<CompileMessage[]>(
    output, '### COMPILE_MESSAGES_START ###', '### COMPILE_MESSAGES_END ###'
  );
  const meta = extractBlock<CompileMeta>(
    output, '### COMPILE_META_START ###', '### COMPILE_META_END ###'
  );
  const list = Array.isArray(messages) ? messages : [];
  const isErr = (m: CompileMessage) => m.severity === 'error' || m.severity === 'fatal';
  return {
    parsed: Array.isArray(messages) && meta !== undefined,
    reliable: meta?.build_category_read === true,
    messages: list,
    errors: list.filter(isErr),
    warnings: list.filter((m) => m.severity === 'warning'),
    meta,
  };
}

function formatLocation(m: CompileMessage): string {
  if (!m.object) return m.position ? ` [${m.position}]` : '';
  if (m.line == null) return ` [${m.object}]`;
  const col = m.column != null ? `:${m.column}` : '';
  const section = m.section ? ` (${m.section})` : '';
  return ` [${m.object}:${m.line}${col}${section}]`;
}

export function formatMsg(m: CompileMessage): string {
  const loc = formatLocation(m);
  const code = m.code ? ` ${m.code}` : '';
  return `${m.severity.toUpperCase()}${code}: ${m.text}${loc}`;
}

/** Human-readable report. `isError` is true for compile errors or unreadable results. */
export function formatCompileSummary(
  summary: CompileSummary,
  header: string
): { text: string; isError: boolean } {
  if (!summary.parsed) {
    return {
      text: `${header}\nCompile messages could not be parsed from the script output; result unknown.`,
      isError: true,
    };
  }
  const scanned = summary.meta?.categories_scanned ?? [];
  let text = `${header}\n${summary.errors.length} error(s), ${summary.warnings.length} warning(s).`;
  if (summary.meta?.settled === false) {
    text +=
      `\nWARNING: messages were still changing after ${summary.meta.settle_ms ?? '?'} ms (background precompile);` +
      ' run get_compile_messages again for the final result.';
  }
  if (summary.messages.some((m) => /More than \d+ (warnings|errors) occ?urr?ed/i.test(m.text))) {
    text += '\nNOTE: CODESYS truncated the message list (limit reached); the real count is higher.';
  }
  if (!summary.reliable) {
    text +=
      '\nWARNING: the Build message category could not be read, so these counts are NOT reliable.' +
      ` Categories read: ${scanned.length ? scanned.join(', ') : '(none)'}.`;
  }
  if (summary.errors.length > 0) {
    text += '\n\nErrors:\n' + summary.errors.map(formatMsg).join('\n');
  }
  if (summary.warnings.length > 0) {
    text += '\n\nWarnings:\n' + summary.warnings.map(formatMsg).join('\n');
  }
  return { text, isError: summary.errors.length > 0 || !summary.reliable };
}

/**
 * Messages of one object and its children. objectPath may be shortened
 * ('Application/FB_Test'): it matches when its segments appear contiguously
 * in the message's object path ('Device/Plc Logic/Application/FB_Test/M1').
 */
export function filterByObject(summary: CompileSummary, objectPath: string): CompileSummary {
  const want = objectPath.replace(/\\/g, '/').split('/').map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (want.length === 0) return summary;
  const matches = (m: CompileMessage): boolean => {
    if (!m.object) return false;
    const segs = m.object.split('/').map((x) => x.trim().toLowerCase());
    for (let i = 0; i + want.length <= segs.length; i++) {
      if (want.every((w, k) => segs[i + k] === w)) return true;
    }
    return false;
  };
  const messages = summary.messages.filter(matches);
  return {
    ...summary,
    messages,
    errors: summary.errors.filter(matches),
    warnings: summary.warnings.filter(matches),
  };
}

/** Short result of a scoped check after a write (no build involved). */
export function formatObjectCheck(summary: CompileSummary, objectPath: string): string {
  if (!summary.parsed) return `Check of ${objectPath}: compiler messages could not be read.`;
  let text = `Check of ${objectPath} (background precompile, no build): ${summary.errors.length} error(s), ${summary.warnings.length} warning(s).`;
  if (summary.meta?.settled === false) text += ' Messages were still changing; run get_compile_messages again.';
  if (summary.errors.length) text += '\nErrors:\n' + summary.errors.map(formatMsg).join('\n');
  if (summary.warnings.length) text += '\nWarnings:\n' + summary.warnings.map(formatMsg).join('\n');
  return text;
}
