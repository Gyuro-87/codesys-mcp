import { describe, it, expect } from 'vitest';
import { validateInterfaceDeclaration, stripCommentsAndPragmas } from '../../src/visu-interface';

const ok = (text: string) => {
  const r = validateInterfaceDeclaration(text);
  expect(r, `${text}\n-> ${r.error}`).toEqual({ ok: true });
};
const bad = (text: string, fragment: string | RegExp) => {
  const r = validateInterfaceDeclaration(text);
  expect(r.ok, text).toBe(false);
  expect(r.error).toMatch(fragment);
};

describe('validateInterfaceDeclaration: accepted', () => {
  it('empty interface, whitespace or comments only', () => {
    ok('');
    ok('   \r\n\t');
    ok('// nothing here\n(* nor here *)');
  });

  it('simple blocks of every allowed kind', () => {
    ok('VAR_IN_OUT\n\tstItem : ST_Row;\nEND_VAR');
    ok('VAR_INPUT\n\tbEnable : BOOL;\nEND_VAR\nVAR_OUTPUT\n\tnState : INT;\nEND_VAR\nVAR\n\tx : DINT;\nEND_VAR');
    ok('var_in_out x : INT; end_var');
  });

  it('qualifiers CONSTANT, RETAIN, PERSISTENT', () => {
    ok('VAR CONSTANT\n\tc_nMax : INT := 10;\nEND_VAR');
    ok('VAR RETAIN PERSISTENT\n\tn : UDINT;\nEND_VAR');
  });

  it('name lists and initial values', () => {
    ok('VAR_INPUT\n\ta, b , c : INT := 0;\n\tsText : STRING := \'a;b:c\';\nEND_VAR');
    ok('VAR\n\tst : ST_Point := (x := 1, y := 2);\n\tan : ARRAY[1..3] OF INT := [1, 2, 3];\nEND_VAR');
  });

  it('ARRAY, STRING(n), WSTRING, POINTER TO, REFERENCE TO, namespaces', () => {
    ok([
      'VAR_IN_OUT',
      '\tastRows : ARRAY[0..9] OF ST_Row;',
      '\taMatrix : ARRAY[1..2, 1..3] OF ARRAY[0..1] OF REAL;',
      '\tsName : STRING(80);',
      '\twsName : WSTRING[40];',
      '\tpData : POINTER TO BYTE;',
      '\trefRow : REFERENCE TO ST_Row;',
      '\taGeneric : ARRAY[*] OF INT;',
      '\teMode : Lib.E_Mode;',
      '\tnRange : INT(0..100);',
      'END_VAR',
    ].join('\n'));
  });

  it('ignores comments, nested comments and attribute pragmas', () => {
    ok([
      '// header',
      '{attribute \'qualified_only\'}',
      'VAR_IN_OUT (* block (* nested *) comment *)',
      '\t{attribute \'hide\'}',
      '\tstItem : ST_Row; // trailing ; END_VAR',
      'END_VAR',
    ].join('\n'));
  });

  it('identifiers that only start like a keyword', () => {
    ok('VAR_INPUT\n\tvar_count : INT;\n\tvariable : BOOL;\n\tend_value : INT;\nEND_VAR');
  });
});

describe('validateInterfaceDeclaration: rejected', () => {
  it('the live-test case: missing type', () => {
    bad('VAR_IN_OUT x : ; END_VAR', /type is missing/);
  });

  it('missing type with a name list', () => {
    bad('VAR_INPUT\n\ta, b : ;\nEND_VAR', /type is missing/);
  });

  it('incomplete ARRAY / POINTER / REFERENCE types', () => {
    bad('VAR_INPUT a : ARRAY[1..3] OF; END_VAR', /invalid or incomplete type/);
    bad('VAR_INPUT p : POINTER TO; END_VAR', /invalid or incomplete type/);
    bad('VAR_IN_OUT r : REFERENCE TO ; END_VAR', /invalid or incomplete type/);
    bad('VAR_INPUT a : ARRAY OF INT; END_VAR', /invalid or incomplete type/);
  });

  it('missing colon or name', () => {
    bad('VAR_INPUT x INT; END_VAR', /not a declaration/);
    bad('VAR_INPUT : INT; END_VAR', /not a declaration/);
    bad('VAR_INPUT x := 5; END_VAR', /not a declaration/);
  });

  it('empty initial value', () => {
    bad('VAR_INPUT x : INT := ; END_VAR', /initial value is missing/);
  });

  it('missing semicolon', () => {
    bad('VAR_INPUT\n\tx : INT\nEND_VAR', /missing ';'/);
  });

  it('unpaired END_VAR and missing END_VAR', () => {
    bad('END_VAR', /without a matching VAR/);
    bad('VAR_INPUT x : INT; END_VAR END_VAR', /without a matching VAR/);
    bad('VAR_INPUT x : INT;', /missing END_VAR/);
  });

  it('nested blocks', () => {
    bad('VAR_INPUT\n\tx : INT;\nVAR_IN_OUT\n\ty : INT;\nEND_VAR\nEND_VAR', /cannot be nested/);
  });

  it('block kinds that a visualization interface does not take', () => {
    bad('VAR_TEMP x : INT; END_VAR', /not allowed/);
    bad('VAR_GLOBAL x : INT; END_VAR', /not allowed/);
  });

  it('text outside a block', () => {
    bad('x : INT;', /outside a VAR block/);
  });

  it('unterminated comment, pragma or string', () => {
    bad('VAR_INPUT (* x : INT; END_VAR', /Unterminated comment/);
    bad('{attribute \'x\' VAR_INPUT x : INT; END_VAR', /Unterminated pragma/);
    bad("VAR_INPUT s : STRING := 'abc; END_VAR", /Unterminated string/);
  });
});

describe('stripCommentsAndPragmas', () => {
  it('blanks comments and pragmas, keeps code, collapses strings', () => {
    expect(stripCommentsAndPragmas("a (* c *) b // d\nc {p} 'x;y'"))
      .toBe("a   b  \nc   ''");
  });

  it('honours $-escapes inside strings', () => {
    expect(stripCommentsAndPragmas("'it$'s' x")).toBe("'' x");
  });
});
