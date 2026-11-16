/**
 * Light syntax check of a visualization interface declaration, run before the
 * create_visualization / set_visualization_interface scripts. It only catches
 * obvious mistakes (missing type, unpaired END_VAR, missing ';'); the CODESYS
 * compiler does the full check. CODESYS accepts a broken interface on import
 * and only reports it at compile time, so without this the object is saved.
 */

export interface InterfaceCheck {
  ok: boolean;
  error?: string;
}

const BLOCK_RE = /^(VAR_IN_OUT|VAR_INPUT|VAR_OUTPUT|VAR)\b((?:\s+(?:CONSTANT|RETAIN|PERSISTENT)\b)*)/i;
// Block keywords only: identifiers such as 'var_count' are legal variable names.
const ANY_VAR_KEYWORD_RE = /\b(VAR|VAR_INPUT|VAR_OUTPUT|VAR_IN_OUT|VAR_TEMP|VAR_STAT|VAR_INST|VAR_GLOBAL|VAR_EXTERNAL|VAR_CONFIG)\b/i;
const END_VAR_RE = /\bEND_VAR\b/i;
const NAMES_RE = /^([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*(?:AT\s+%[A-Za-z0-9_.*]+\s*)?:(?!=)([\s\S]*)$/i;
// (POINTER TO | REFERENCE TO | ARRAY[..] OF)* base, base = name[.name] [ (..) | [..] ] or an inline enum (..)
const TYPE_RE = /^(?:(?:POINTER\s+TO|REFERENCE\s+TO|ARRAY\s*\[[^\]]+\]\s*OF)\s+)*(?:[A-Za-z_][\w.]*(?:\s*(?:\([^()]*\)|\[[^\]]*\]))?|\([^()]+\))$/i;

/** Replace comments and pragmas with blanks and string literals with ''. */
export function stripCommentsAndPragmas(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += ' ';
    } else if (c === '(' && n === '*') {
      let depth = 0;
      while (i < text.length) {
        if (text[i] === '(' && text[i + 1] === '*') { depth++; i += 2; continue; }
        if (text[i] === '*' && text[i + 1] === ')') { depth--; i += 2; if (depth === 0) break; continue; }
        i++;
      }
      if (depth > 0) throw new InterfaceSyntaxError("Unterminated comment '(*'.");
      out += ' ';
    } else if (c === '{') {
      const end = text.indexOf('}', i);
      if (end < 0) throw new InterfaceSyntaxError("Unterminated pragma '{'.");
      i = end + 1;
      out += ' ';
    } else if (c === "'" || c === '"') {
      i++;
      while (i < text.length && text[i] !== c) i += text[i] === '$' ? 2 : 1;
      if (i >= text.length) throw new InterfaceSyntaxError(`Unterminated string literal (${c}).`);
      i++;
      out += "''";
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

class InterfaceSyntaxError extends Error {}

const shorten = (s: string): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > 60 ? `${t.slice(0, 57)}...` : t;
};

function checkDeclaration(decl: string, block: string): void {
  const m = NAMES_RE.exec(decl);
  if (!m) {
    throw new InterfaceSyntaxError(`${block}: '${shorten(decl)}' is not a declaration of the form 'name : type;'.`);
  }
  const rest = m[2];
  const assign = rest.indexOf(':=');
  const type = (assign >= 0 ? rest.slice(0, assign) : rest).trim();
  if (!type) {
    throw new InterfaceSyntaxError(`${block}: type is missing in '${shorten(decl)}'.`);
  }
  if (!TYPE_RE.test(type)) {
    throw new InterfaceSyntaxError(`${block}: invalid or incomplete type '${shorten(type)}' in '${shorten(decl)}'.`);
  }
  if (assign >= 0 && !rest.slice(assign + 2).trim()) {
    throw new InterfaceSyntaxError(`${block}: initial value is missing after ':=' in '${shorten(decl)}'.`);
  }
}

function checkBody(body: string, block: string): void {
  const nested = ANY_VAR_KEYWORD_RE.exec(body);
  if (nested) {
    throw new InterfaceSyntaxError(`${block}: '${nested[1]}' inside the block (blocks cannot be nested; close it with END_VAR first).`);
  }
  const parts = body.split(';');
  const tail = parts.pop() ?? '';
  if (tail.trim()) {
    throw new InterfaceSyntaxError(`${block}: missing ';' after '${shorten(tail)}'.`);
  }
  for (const part of parts) {
    if (part.trim()) checkDeclaration(part.trim(), block);
  }
}

/** Validate an interface declaration; an empty one (or only comments) is valid. */
export function validateInterfaceDeclaration(text: string): InterfaceCheck {
  try {
    const src = stripCommentsAndPragmas(text ?? '');
    let rest = src;
    for (;;) {
      rest = rest.replace(/^\s+/, '');
      if (!rest) return { ok: true };
      if (/^END_VAR\b/i.test(rest)) throw new InterfaceSyntaxError("END_VAR without a matching VAR block.");
      const head = BLOCK_RE.exec(rest);
      if (!head) {
        const kw = /^VAR_\w+/i.exec(rest);
        throw new InterfaceSyntaxError(kw
          ? `'${kw[0]}' is not allowed in a visualization interface (use VAR, VAR_INPUT, VAR_OUTPUT or VAR_IN_OUT).`
          : `Unexpected text outside a VAR block: '${shorten(rest)}'.`);
      }
      const block = head[1].toUpperCase();
      rest = rest.slice(head[0].length);
      const end = END_VAR_RE.exec(rest);
      if (!end) throw new InterfaceSyntaxError(`${block}: missing END_VAR.`);
      checkBody(rest.slice(0, end.index), block);
      rest = rest.slice(end.index + end[0].length);
    }
  } catch (err) {
    if (err instanceof InterfaceSyntaxError) return { ok: false, error: err.message };
    throw err;
  }
}
