import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { parseCompileOutput, formatCompileSummary } from '../../src/compile-messages';
import { ScriptManager } from '../../src/script-manager';

const block = (messages: unknown, meta?: unknown) =>
  'DEBUG: noise\n### COMPILE_MESSAGES_START ###\n' +
  JSON.stringify(messages) +
  '\n### COMPILE_MESSAGES_END ###\n' +
  (meta === undefined
    ? ''
    : '### COMPILE_META_START ###\n' + JSON.stringify(meta) + '\n### COMPILE_META_END ###\n') +
  'SCRIPT_SUCCESS: done\n';

describe('compile message summary', () => {
  it('reports a reliable clean build as 0/0 without error', () => {
    const s = parseCompileOutput(block([], { categories_scanned: ['Build'], build_category_read: true }));
    expect(s.parsed).toBe(true);
    expect(s.reliable).toBe(true);
    const f = formatCompileSummary(s, 'hdr');
    expect(f.text).toContain('0 error(s), 0 warning(s).');
    expect(f.text).not.toContain('NOT reliable');
    expect(f.isError).toBe(false);
  });

  it('flags an empty result as unreliable when the Build category was not read', () => {
    const s = parseCompileOutput(block([], { categories_scanned: ['Script Messages'], build_category_read: false }));
    const f = formatCompileSummary(s, 'hdr');
    expect(f.text).toContain('NOT reliable');
    expect(f.text).toContain('Script Messages');
    expect(f.isError).toBe(true);
  });

  it('notes when CODESYS truncated the warning list', () => {
    const s = parseCompileOutput(block(
      [{ severity: 'warning', text: 'More than 100 warnings occured: Skipping all further warning messages' }],
      { categories_scanned: ['Build'], build_category_read: true }
    ));
    expect(formatCompileSummary(s, 'hdr').text).toContain('truncated');
  });

  it('treats output without the meta block (old scripts) as unparsed', () => {
    const f = formatCompileSummary(parseCompileOutput(block([])), 'hdr');
    expect(f.text).toContain('result unknown');
    expect(f.isError).toBe(true);
  });

  it('counts errors (incl. fatal) and warnings, keeps non-ASCII text intact', () => {
    const s = parseCompileOutput(block(
      [
        { severity: 'error', text: "Unerwartetes Token 'ő'", object: 'FB_McpTest', line: 3, code: 'C0077' },
        { severity: 'fatal', text: 'x' },
        { severity: 'warning', text: 'árvíztűrő' },
      ],
      { categories_scanned: ['Build'], build_category_read: true }
    ));
    expect(s.errors).toHaveLength(2);
    expect(s.warnings).toHaveLength(1);
    const f = formatCompileSummary(s, 'hdr');
    expect(f.text).toContain('2 error(s), 1 warning(s).');
    expect(f.text).toContain("ERROR C0077: Unerwartetes Token 'ő' [FB_McpTest:3]");
    expect(f.text).toContain('árvíztűrő');
    expect(f.isError).toBe(true);
  });
});

describe('script templates carry non-ASCII parameters unchanged', () => {
  it('interpolates Hungarian text into set_pou_code verbatim', () => {
    const mgr = new ScriptManager(path.join(__dirname, '..', '..', 'src', 'scripts'));
    const comment = '// árvíztűrő tükörfúrógép ÁRVÍZTŰRŐ TÜKÖRFÚRÓGÉP';
    const script = mgr.prepareScript('set_pou_code', {
      POU_FULL_PATH: 'Application/FB_X',
      DECLARATION_CONTENT: comment,
      IMPLEMENTATION_CONTENT: '',
      UPDATE_DECL: '1',
      UPDATE_IMPL: '0',
    });
    expect(script).toContain(comment);
    // utf-8 round trip is what the watcher now decodes
    expect(Buffer.from(script, 'utf-8').toString('utf-8')).toContain('ő');
  });
});
