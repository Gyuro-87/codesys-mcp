import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { prepareAddElements, prepareUpdates, formatElementTypes, VisuValidationError } from '../../src/visu';
import { ScriptManager } from '../../src/script-manager';

const problems = (fn: () => unknown): string[] => {
  try {
    fn();
    return [];
  } catch (e) {
    if (e instanceof VisuValidationError) return e.problems;
    throw e;
  }
};

describe('font size (Font variables.Size)', () => {
  it('accepts fontSize as pt or expression and maps it to the property path', () => {
    const [a, b] = prepareAddElements([
      { type: 'Rectangle', text: 'Big', fontSize: 28 },
      { type: 'Rectangle', text: 'Dyn', props: { 'Font variables.Size': 'GVL.iSize' } },
    ]);
    expect(a.props['Font variables.Size']).toBe(28);
    expect(b.props['Font variables.Size']).toBe('GVL.iSize');
    expect(prepareUpdates([{ element: 'lbl', fontSize: 14 }])[0]).toBeDefined();
  });

  it('rejects invalid sizes and keeps other style objects read-only', () => {
    expect(problems(() => prepareAddElements([{ type: 'Rectangle', fontSize: 0 }]))[0]).toContain('expects a font size in pt');
    expect(problems(() => prepareAddElements([{ type: 'Rectangle', props: { 'Font variables.Size': ' ' } }]))[0]).toContain('expects a font size in pt');
    expect(problems(() => prepareAddElements([{ type: 'Rectangle', props: { 'Text properties.Font alarm color': 'x' } }]))[0]).toContain('read-only');
  });

  it('is documented as writable in list_visu_element_types', () => {
    expect(formatElementTypes('Rectangle')).toContain('Font variables.Size: complex (font size in pt or expression)');
  });

  it('writes the FontSizeObject expression instead of replacing the object', () => {
    const src = new ScriptManager(path.join(__dirname, '..', '..', 'src', 'scripts')).loadTemplate('_visu_utils');
    expect(src).toContain('raw.Expression = value');
    expect(src).toContain('elem.set_property(path, raw)');
  });
});

describe('font size in get_visualization', () => {
  it('hides an empty Font variables.Size and shows a set one', async () => {
    const { shapeElement } = await import('../../src/visu');
    const base = { uid: 'u', index: 0, id: 0, typeName: 'VisuFbElemSimple', elementName: 'r', shape: '', name: 'r', x: 0, y: 0, width: 10, height: 10 };
    const empty = shapeElement({ ...base, properties: { 'Font variables.Size': '' } } as never, false);
    const set = shapeElement({ ...base, properties: { 'Font variables.Size': '28' } } as never, false);
    expect(JSON.stringify(empty)).not.toContain('Font variables.Size');
    expect((set.properties as Record<string, unknown>)['Font variables.Size']).toBe('28');
  });
});
