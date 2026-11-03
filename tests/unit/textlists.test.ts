import { describe, it, expect } from 'vitest';
import * as path from 'path';
import {
  encodeTextListPayload, formatTextListIndex, formatSetTextListResult, SetTextListResult,
} from '../../src/textlists';
import { ScriptManager } from '../../src/script-manager';

const baseResult = (over: Partial<SetTextListResult> = {}): SetTextListResult => ({
  path: 'Device/Plc Logic/Application/TL_Test',
  created: false, dryRun: false, mode: 'merge', saved: true,
  languages: ['de', 'en'], languagesAdded: [], languagesRemoved: [],
  added: [], updated: [], removed: [], conflicts: [], unchanged: 0, rowCount: 0,
  ...over,
});

describe('text list payload', () => {
  it('round-trips accented text, quotes and newlines through base64 utf-8', () => {
    const payload = {
      rows: [{ id: '1', text: 'Fürdőszoba "kapcsoló"\nő ű', translations: { en: "it's" } }],
      mode: 'merge' as const, overwriteTexts: false, fillMissingTranslations: false, dryRun: true,
    };
    const b64 = encodeTextListPayload(payload);
    expect(b64).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(JSON.parse(Buffer.from(b64, 'base64').toString('utf8'))).toEqual(payload);
  });

  it('survives template interpolation unchanged (base64 needs no escaping)', () => {
    const sm = new ScriptManager(path.join(__dirname, '../../src/scripts'));
    const b64 = encodeTextListPayload({
      rows: [{ id: 'x', text: 'a"b\\c' }], mode: 'replace',
      overwriteTexts: false, fillMissingTranslations: false, dryRun: false,
    });
    const script = sm.prepareScriptWithHelpers(
      'set_textlist',
      { PROJECT_FILE_PATH: 'C:/p.project', TEXTLIST_PATH: 'Application/TL_X', PAYLOAD_B64: b64 },
      ['_text_utils', 'ensure_project_open', 'find_object_by_path', '_textlist_utils']
    );
    expect(script).toContain(`PAYLOAD_B64 = "${b64}"`);
    expect(script).toContain('def tl_decode_payload');
    expect(script).not.toMatch(/\{(PAYLOAD_B64|TEXTLIST_PATH|PROJECT_FILE_PATH)\}/);
  });
});

describe('text list formatting', () => {
  it('marks the global text list as read-only in the index', () => {
    const text = formatTextListIndex([
      { name: 'GlobalTextList', path: 'GlobalTextList', languages: [], rowCount: 3, isGlobal: true },
      { name: 'TL_A', path: 'Application/TL_A', languages: ['en'], rowCount: 2, isGlobal: false },
    ]);
    expect(text).toContain('2 text list(s)');
    expect(text).toContain('GlobalTextList (3 row(s); no languages) [global, read-only]');
    expect(text).toContain('Application/TL_A (2 row(s); en)');
  });

  it('reports an empty index', () => {
    expect(formatTextListIndex([])).toBe('No text lists found.');
  });

  it('labels a dry run and lists conflicts with the overwrite hint', () => {
    const text = formatSetTextListResult(baseResult({
      dryRun: true, saved: false, added: ['3'], unchanged: 1, rowCount: 3,
      conflicts: [{ id: '1', field: 'text', current: 'Régi', requested: 'Új' }],
    }));
    expect(text).toContain('DRY RUN (nothing changed)');
    expect(text).toContain('1 added');
    expect(text).toContain('1 conflict(s)');
    expect(text).toContain("[1].text: current 'Régi', requested 'Új'");
    expect(text).toContain('overwriteTexts=true');
  });

  it('reports removals and language changes for replace mode', () => {
    const text = formatSetTextListResult(baseResult({
      mode: 'replace', removed: ['9'], languagesRemoved: ['fr'], languagesAdded: ['en'],
      updated: [{ id: '2', field: 'en', old: '', new: 'Two' }], rowCount: 2,
    }));
    expect(text).toContain('[replace]');
    expect(text).toContain('Removed ids: 9');
    expect(text).toContain('Languages removed: fr');
    expect(text).toContain("Updated [2].en: '' -> 'Two'");
  });
});
