import * as realFs from 'fs';
import { describe, it, expect, vi } from 'vitest';

// Catalog with invented named templates; the real entries come from dev/visu-catalog-gen.py.
vi.mock('fs', async (importOriginal) => {
  const fs = await importOriginal<typeof realFs>();
  const prop = (path: string, kind: string, extra = {}) => ({ path, kind, expression: kind === 'expression', ...extra });
  const named = (type: string, typeName: string, elementName: string, properties: unknown[]) =>
    ({ type, typeName, elementName, source: 'template', templateName: `TPL_${type}`, properties });
  const meter = [prop('Value', 'expression'), prop('Scale.Scale start', 'expression', { default: '0' })];
  const extra = [
    named('Meter90', 'T_Meter', 'E_90', meter),
    named('Meter180', 'T_Meter', 'E_180', meter),
    named('GaugeA1', 'T_Gauge', 'same', meter),
    named('GaugeA2', 'T_Gauge', 'same', meter),
    named('Slider', 'T_Slider', 'Slider', [prop('Mode', 'enum', { enumValues: ['A'] }), prop('Limit', 'int')]),
    named('SpinBox', 'T_Spin', 'Spin', [prop('Mode', 'enum', { enumValues: ['B'] }), prop('Limit', 'expression')]),
    named('BarDisplay', 'T_Bar', 'Bar', [prop('Value', 'expression'),
      prop('Scale.Scale start', 'number', { default: 0 }), prop('Scale.Scale end', 'number', { default: 100 })]),
  ];
  return {
    ...fs,
    readFileSync: (file: string, enc: BufferEncoding) => {
      const text = fs.readFileSync(file, enc);
      if (!String(file).endsWith('visu-catalog.json')) return text;
      const data = JSON.parse(text as string);
      data.types = [...data.types.filter((t: { templateName?: string }) => !t.templateName), ...extra];
      return JSON.stringify(data);
    },
  };
});

import {
  prepareAddElements, prepareUpdates, friendlyType, shapeElement, VisuValidationError, RawElement,
} from '../../src/visu';

const raw = (over: Partial<RawElement>): RawElement => ({
  uid: 'u', index: 0, id: 1, typeName: 'T_Meter', elementName: 'E_180', shape: null, name: 'm',
  x: 0, y: 0, width: 10, height: 10, properties: {}, ...over,
});

describe('named templates', () => {
  it('passes the template name, and none for the older template types', () => {
    const [m, t] = prepareAddElements([{ type: 'Meter180' }, { type: 'TextField' }]);
    expect(m).toMatchObject({ kind: 'template', templateTypeName: 'T_Meter', templateName: 'TPL_Meter180' });
    expect(t.templateName).toBeUndefined();
  });

  it('writes a number given for an expression property as a literal', () => {
    const [m] = prepareAddElements([{ type: 'Meter90', props: { 'Scale.Scale start': 0, Value: 'GVL.rLevel' } }]);
    expect(m.props).toEqual({ 'Scale.Scale start': '0', Value: 'GVL.rLevel' });
  });

  it('tells variants with one TypeName apart by the element name, else reports the family', () => {
    expect(friendlyType('T_Meter', null, 'E_90')).toBe('Meter90');
    expect(friendlyType('T_Meter', null, 'E_180')).toBe('Meter180');
    expect(friendlyType('T_Gauge', null, 'same')).toBe('GaugeA');
    expect(friendlyType('T_Slider', null)).toBe('Slider');
  });

  it('drops literal defaults of expression properties when reading', () => {
    const at = (v: string) => shapeElement(raw({ properties: { 'Scale.Scale start': v, Value: 'GVL.r' } }), false);
    expect(at('0')).toMatchObject({ type: 'Meter180', properties: { Value: 'GVL.r' } });
    expect((at('0').properties as object)).not.toHaveProperty('Scale.Scale start');
    expect(at('5').properties).toHaveProperty('Scale.Scale start', '5');
  });

  it('keeps numbers for number properties and refuses other values', () => {
    const [b] = prepareAddElements([{ type: 'BarDisplay', props: { 'Scale.Scale start': 10.5, 'Scale.Scale end': 90 } }]);
    expect(b.props).toEqual({ 'Scale.Scale start': 10.5, 'Scale.Scale end': 90 });
    expect(() => prepareAddElements([{ type: 'BarDisplay', props: { 'Scale.Scale end': 'GVL.rMax' } }])).toThrow(/expects a number/);
  });

  it('refuses a scale start >= end before CODESYS opens its modal dialog', () => {
    expect(() => prepareAddElements([{ type: 'BarDisplay', props: { 'Scale.Scale start': 100 } }])).toThrow(/must be less than/);
    expect(() => prepareAddElements([{ type: 'BarDisplay', props: { 'Scale.Scale end': -1 } }])).toThrow(/must be less than/);
    expect(() => prepareUpdates([{ element: 'b', props: { 'Scale.Scale start': 50, 'Scale.Scale end': 20 } }])).toThrow(/must be less than/);
    // One value on update: the current other value is only known in CODESYS (the script checks it).
    expect(prepareUpdates([{ element: 'b', props: { 'Scale.Scale start': 500 } }])[0].props['Scale.Scale start']).toBe(500);
  });

  it('hides a number property at its default when reading', () => {
    const el = shapeElement(raw({ typeName: 'T_Bar', elementName: 'Bar', properties: { 'Scale.Scale end': 100, 'Scale.Scale start': 5.5 } }), false);
    expect(el).toMatchObject({ type: 'BarDisplay', properties: { 'Scale.Scale start': 5.5 } });
    expect(el.properties as object).not.toHaveProperty('Scale.Scale end');
  });

  it('lists the recomputed label sizes only with includeDefaults', () => {
    const r = raw({ typeName: 'T_Bar', elementName: 'Bar', properties: { 'Label.Text height of labels': 15, 'Label.Maximum text width of labels': 38 } });
    expect(shapeElement(r, false).properties).toEqual({});
    expect(shapeElement(r, true).properties).toHaveProperty('Label.Text height of labels', 15);
  });

  it('accepts an update value that fits one of the types with that path', () => {
    const ok = prepareUpdates([{ element: 'a', props: { Mode: 'B', Limit: 5 } }]);
    expect(ok[0].props).toEqual({ Mode: 'B', Limit: 5 });
    expect(prepareUpdates([{ element: 'a', props: { Limit: 'GVL.iMax' } }])[0].props.Limit).toBe('GVL.iMax');
    expect(() => prepareUpdates([{ element: 'a', props: { Mode: 'C' } }])).toThrow(VisuValidationError);
  });
});
