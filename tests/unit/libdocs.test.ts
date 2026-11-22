import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { cleanDoc, oneLine, rankByName, formatSearch, formatLibraryInfo, LibraryInfoResult } from '../../src/libdocs';
import { encodePayload } from '../../src/pou-edit';
import { ScriptManager } from '../../src/script-manager';

const tonComment = ' Implements a timer with a turn-on delay\r\n\r\n .. code-block:: codesys\r\n\r\n    (* Example declaration *)\r\n    TONInst : TON ;\r\n\r\n .. image:: @(Ton)\r\n\r\n .. cds:ranges::\r\n\r\n     :IN: [TRUE,FALSE]\r\n';

describe('cleanDoc', () => {
  it('turns rst directives into headings and drops images', () => {
    const d = cleanDoc(tonComment);
    expect(d.startsWith('Implements a timer with a turn-on delay')).toBe(true);
    expect(d).toContain('Example:');
    expect(d).toContain('   TONInst : TON ;');
    expect(d).toContain('Value ranges:');
    expect(d).not.toContain('image');
  });
});

describe('oneLine', () => {
  it('joins rst line blocks and converts inline literals', () => {
    expect(oneLine(' | ``FALSE`` if ``IN`` is ``FALSE``\r\n | ``TRUE`` if ``IN`` is ``TRUE``')).toBe('`FALSE` if `IN` is `FALSE` / `TRUE` if `IN` is `TRUE`');
  });
});

describe('rankByName', () => {
  it('puts exact, then prefix, then substring matches first', () => {
    const r = rankByName([{ name: 'TON_TIME' }, { name: 'LTON' }, { name: 'TON' }], 'ton').map((x) => x.name);
    expect(r).toEqual(['TON', 'TON_TIME', 'LTON']);
  });
});

describe('formatSearch', () => {
  it('lists referenced libraries before dependencies and ranks elements', () => {
    const t = formatSearch({
      scope: 'referenced', query: 'ton', truncated: false,
      libraries: [{ library: 'dep, 1.0 (x)', namespace: 'DEP', direct: false }, { library: 'standard, 3.5.18.0 (system)', namespace: 'STANDARD', direct: true }],
      elements: [{ name: 'LTON', kind: 'FunctionBlock', library: 'standard, 3.5.18.0 (system)', namespace: 'STANDARD', summary: 'long' },
                 { name: 'TON', kind: 'FunctionBlock', library: 'standard, 3.5.18.0 (system)', namespace: 'STANDARD', summary: 'Implements a timer' }],
    }, 50);
    const lines = t.split('\n');
    expect(lines[1]).toContain('standard, 3.5.18.0 (system) (namespace STANDARD, referenced)');
    expect(t.indexOf('FUNCTION_BLOCK TON ')).toBeLessThan(t.indexOf('FUNCTION_BLOCK LTON'));
    expect(t).toContain('[STANDARD.TON] - Implements a timer');
    expect(formatSearch({ scope: 'installed', query: 'x', truncated: false, libraries: [], elements: [] }, 5)).toMatch(/Nothing matches/);
  });
});

describe('formatLibraryInfo', () => {
  const ton: LibraryInfoResult = {
    source: 'language model', library: 'standard, 3.5.18.0 (system)', namespace: 'STANDARD',
    element: {
      name: 'TON', kind: 'FunctionBlock', summary: 'Implements a timer with a turn-on delay', comment: tonComment,
      inputs: [{ name: 'IN', type: 'BOOL', comment: ' Rising edge: starts delay counter\r\n Falling edge: resets delay counter', initial: null, hidden: false },
               { name: 'PT', type: 'TIME', comment: ' Time for the delay counter [ms] ', initial: null, hidden: false }],
      outputs: [{ name: 'Q', type: 'BOOL', comment: '', initial: null, hidden: false }],
      inouts: [],
      members: [],
    },
  };
  it('renders an element like a declaration with comments', () => {
    const t = formatLibraryInfo(ton);
    expect(t.split('\n')[0]).toBe('FUNCTION_BLOCK TON    (standard, 3.5.18.0 (system), namespace STANDARD)');
    expect(t).toContain('VAR_INPUT\n    IN : BOOL;  // Rising edge: starts delay counter / Falling edge: resets delay counter');
    expect(t).not.toContain('VAR  (internal)');
    expect(t).toContain('VAR_OUTPUT\n    Q : BOOL;\nEND_VAR');
    expect(t).not.toContain('VAR_IN_OUT');
  });
  it('shows the return type of a function in the header', () => {
    const t = formatLibraryInfo({ source: 'language model', library: 'standard, 3.5.18.0 (system)', element: {
      name: 'LEN', kind: 'Function', summary: '', comment: '',
      inputs: [{ name: 'STR', type: 'STRING(255)', comment: '', initial: null, hidden: false }],
      outputs: [{ name: 'LEN', type: 'INT', comment: '', initial: null, hidden: false }], inouts: [], members: [] } });
    expect(t.split('\n')[0]).toBe('FUNCTION LEN : INT    (standard, 3.5.18.0 (system))');
    expect(t).not.toContain('VAR_OUTPUT');
  });
  it('hides internal variables unless asked and notes browser-only results', () => {
    const withHidden: LibraryInfoResult = { ...ton, element: { ...ton.element!, inputs: [...ton.element!.inputs!, { name: 'M', type: 'BOOL', comment: '', initial: null, hidden: true }] } };
    expect(formatLibraryInfo(withHidden)).not.toContain('M : BOOL');
    expect(formatLibraryInfo(withHidden, true)).toContain('M : BOOL');
    const withLocals: LibraryInfoResult = { ...ton, element: { ...ton.element!, attributes: ['hide_all_locals'], locals: [{ name: 'STARTTIME', type: 'TIME', comment: ' internal variable ', initial: null, hidden: true }] } };
    expect(formatLibraryInfo(withLocals)).toContain('Attributes: hide_all_locals');
    expect(formatLibraryInfo(withLocals)).not.toContain('STARTTIME');
    expect(formatLibraryInfo(withLocals, true)).toContain('VAR  (internal)\n    STARTTIME : TIME;  // internal variable');
    const b = formatLibraryInfo({ source: 'library browser', library: 'Util, 3.5.17.0 (System)', elements: [{ name: 'BLINK', folder: 'Signals', summary: 'blinks' }] });
    expect(b).toContain('Signals:');
    expect(b).toContain('names and comments only');
  });
});

describe('library scripts', () => {
  const sm = new ScriptManager(path.join(__dirname, '../../src/scripts'));
  for (const name of ['search_libraries', 'library_info']) {
    it(`${name} interpolates with its helpers`, () => {
      const script = sm.prepareScriptWithHelpers(
        name, { PROJECT_FILE_PATH: 'C:/p.project', PAYLOAD_B64: encodePayload({ query: 'TON', libraryName: 'Standard' }) },
        ['_text_utils', 'require_project_open', '_pou_text_utils', '_lib_utils']
      );
      expect(script).toContain('def lb_contexts');
      expect(script).not.toMatch(/\{(PAYLOAD_B64|PROJECT_FILE_PATH)\}/);
    });
  }
});
