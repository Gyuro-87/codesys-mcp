import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { applyEdits, unifiedDiff, formatPouCode, encodePayload, toLf } from '../../src/pou-edit';
import { ScriptManager } from '../../src/script-manager';

const decl = 'FUNCTION_BLOCK FB_Pump\r\nVAR_INPUT\r\n\txStart : BOOL;\r\nEND_VAR\r\nVAR\r\n\tnCount : INT;\r\nEND_VAR';
const impl = 'IF xStart THEN\r\n\tnCount := nCount + 1;\r\nEND_IF\r\nnCount := nCount;';

describe('applyEdits', () => {
  it('replaces a unique match and keeps CRLF', () => {
    const r = applyEdits({ declaration: decl, implementation: impl }, [{ oldText: 'xStart : BOOL;', newText: 'xStart : BOOL; // indítás' }]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(Object.keys(r.texts)).toEqual(['declaration']);
    expect(r.texts.declaration).toContain('\txStart : BOOL; // indítás\r\nEND_VAR');
    expect(r.texts.declaration!.split('\r\n').length).toBe(decl.split('\r\n').length);
    expect(r.changes[0]).toMatchObject({ section: 'declaration', startLine: 3, endLine: 3, count: 1 });
  });

  it('matches multi-line oldText given with LF against CRLF text', () => {
    const r = applyEdits({ declaration: decl, implementation: impl }, [
      { oldText: 'IF xStart THEN\n\tnCount := nCount + 1;\nEND_IF', newText: 'IF xStart THEN\n\tnCount := nCount + 2;\nEND_IF' },
    ], 'implementation');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.texts.implementation).toBe(impl.replace('+ 1', '+ 2'));
  });

  it('refuses an ambiguous match and lists lines in both sections', () => {
    const r = applyEdits({ declaration: decl, implementation: impl }, [{ oldText: 'nCount', newText: 'nCnt' }]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toMatch(/matches 5 times/);
      expect(r.error).toMatch(/declaration line\(s\) 6/);
      expect(r.error).toMatch(/implementation line\(s\) 2, 2, 4, 4/);
    }
  });

  it('replaceAll replaces in both sections', () => {
    const r = applyEdits({ declaration: decl, implementation: impl }, [{ oldText: 'nCount', newText: 'nCnt', replaceAll: true }]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.texts.declaration).not.toContain('nCount');
      expect(r.texts.implementation).not.toContain('nCount');
      expect(r.changes.map((c) => c.count)).toEqual([1, 4]);
    }
  });

  it('gives a whitespace hint when only a loose match exists', () => {
    const r = applyEdits({ declaration: decl, implementation: impl }, [{ oldText: 'nCount  :=  nCount + 1;', newText: 'x' }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/not found.*ignoring whitespace in implementation line\(s\) 2/);
  });

  it('is all-or-nothing: a failing later edit returns an error', () => {
    const r = applyEdits({ declaration: decl, implementation: impl }, [
      { oldText: 'xStart : BOOL;', newText: 'xRun : BOOL;' },
      { oldText: 'does not exist', newText: '' },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/^Edit 2/);
  });

  it('applies edits in sequence (second sees the first result)', () => {
    const r = applyEdits({ declaration: decl, implementation: impl }, [
      { oldText: 'xStart : BOOL;', newText: 'xRun : BOOL;' },
      { oldText: 'xRun : BOOL;', newText: 'xRun : BOOL := TRUE;' },
    ], 'declaration');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.texts.declaration).toContain('xRun : BOOL := TRUE;');
  });

  it('reports a missing section and a no-op', () => {
    const miss = applyEdits({ declaration: 'TYPE E : (A, B); END_TYPE', implementation: null }, [{ oldText: 'A', newText: 'C' }], 'implementation');
    expect(miss.ok).toBe(false);
    const same = applyEdits({ declaration: decl, implementation: impl }, [{ oldText: 'xStart', newText: 'xStart' }], 'declaration');
    expect(same.ok && Object.keys(same.texts).length).toBe(0);
  });

  it('does not count a trailing newline of newText as an extra line', () => {
    const r = applyEdits({ declaration: decl, implementation: impl }, [
      { oldText: 'VAR\r\n\tnCount : INT;\r\nEND_VAR', newText: 'VAR\n\tnCount : INT;\n\tiCnt : INT;\nEND_VAR\n' },
    ], 'declaration');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.changes[0]).toMatchObject({ startLine: 5, endLine: 8 });
  });

  it('fills an empty section with an empty oldText, refuses it otherwise', () => {
    const r = applyEdits({ declaration: decl, implementation: '' }, [{ oldText: '', newText: 'fb(x := TRUE);' }], 'implementation');
    expect(r.ok && r.texts.implementation).toBe('fb(x := TRUE);');
    const bad = applyEdits({ declaration: decl, implementation: impl }, [{ oldText: '', newText: 'x' }], 'implementation');
    expect(bad.ok).toBe(false);
  });

  it('deletes with an empty newText', () => {
    const r = applyEdits({ declaration: decl, implementation: impl }, [{ oldText: '\r\nnCount := nCount;', newText: '' }], 'implementation');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.texts.implementation).toBe('IF xStart THEN\r\n\tnCount := nCount + 1;\r\nEND_IF');
  });
});

describe('unifiedDiff', () => {
  it('shows only the changed lines with context', () => {
    const a = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6'].join('\r\n');
    const b = ['l1', 'l2', 'l3', 'L4', 'l5', 'l6'].join('\n');
    expect(unifiedDiff(a, b)).toBe(['@@ -2,5 +2,5 @@', ' l2', ' l3', '-l4', '+L4', ' l5', ' l6'].join('\n'));
  });

  it('handles insertions and truncates long diffs', () => {
    const a = 'a\nb';
    const b = 'a\n' + Array.from({ length: 100 }, (_, i) => `x${i}`).join('\n') + '\nb';
    const d = unifiedDiff(a, b, 2, 10);
    expect(d.split('\n')[0]).toBe('@@ -1,2 +1,102 @@');
    expect(d).toMatch(/diff truncated/);
  });

  it('is empty for identical texts', () => {
    expect(unifiedDiff('a\r\nb', 'a\nb')).toBe('');
  });
});

describe('formatPouCode', () => {
  const r = {
    path: 'Application/FB_Pump', name: 'FB_Pump', type: 'ScriptObject',
    declaration: { text: decl, hash: 'h1' }, implementation: { text: impl, hash: 'h2' },
    children: [{ path: 'Application/FB_Pump/Start', name: 'Start', type: 'ScriptObject', declaration: { text: 'METHOD Start : BOOL', hash: 'h3' }, implementation: { text: '', hash: 'h4' } }],
  };

  it('numbers lines and limits the range per section', () => {
    const t = formatPouCode(r, { section: 'implementation', startLine: 2, endLine: 3, lineNumbers: true });
    expect(t).toContain('(lines 2-3 of 4)');
    expect(t).toContain('2| \tnCount := nCount + 1;');
    expect(t).not.toContain('1| IF');
    expect(t).toContain('=== Application/FB_Pump/Start');
    expect(t).toContain('(empty)');
  });

  it('can return plain text without prefixes', () => {
    const t = formatPouCode({ ...r, children: [] }, { section: 'declaration', lineNumbers: false });
    expect(t).toContain(toLf(decl));
    expect(t).not.toContain('Line-number prefixes');
  });
});

describe('write payload', () => {
  it('survives interpolation into write_pou_text', () => {
    const sm = new ScriptManager(path.join(__dirname, '../../src/scripts'));
    const b64 = encodePayload({ path: 'Application/P', sections: { implementation: { text: 'x := "a\\b";\r\n// ő', expectedHash: 'abc' } } });
    const script = sm.prepareScriptWithHelpers(
      'write_pou_text',
      { PROJECT_FILE_PATH: 'C:/p.project', PAYLOAD_B64: b64 },
      ['_text_utils', 'ensure_project_open', 'find_object_by_path', '_pou_text_utils']
    );
    expect(script).toContain(`PAYLOAD_B64 = "${b64}"`);
    expect(script).toContain('def pt_hash');
    expect(script).not.toMatch(/\{(PAYLOAD_B64|PROJECT_FILE_PATH)\}/);
  });
});
