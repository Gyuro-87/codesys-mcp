import { describe, it, expect } from 'vitest';
import * as path from 'path';
import {
  getCatalog, findType, friendlyType, prepareAddElements, prepareUpdates, encodeVisuPayload,
  VisuValidationError, shapeElement, formatVisuIndex, formatAddResult, formatUpdateResult,
  formatDeleteResult, formatInterfaceResult, formatElementTypes, RawElement,
} from '../../src/visu';
import { ScriptManager } from '../../src/script-manager';

const problems = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (err) {
    if (err instanceof VisuValidationError) return err.problems;
    throw err;
  }
  throw new Error('expected a VisuValidationError');
};

describe('visu catalog', () => {
  it('contains the required element types', () => {
    for (const t of ['Rectangle', 'Ellipse', 'Button', 'Frame', 'TextField', 'CheckBox']) {
      expect(findType(t), t).toBeDefined();
    }
  });

  it('maps TypeName + shape to the friendly type', () => {
    expect(friendlyType('VisuFbElemSimple', '')).toBe('Rectangle');
    expect(friendlyType('VisuFbElemSimple', 'VISU_ST_CIRCLE')).toBe('Ellipse');
    expect(friendlyType('VisuFbElemSimple', 'VISU_ST_ROUNDRECT')).toBe('RoundedRectangle');
    expect(friendlyType('VisuFbCheckbox', null)).toBe('CheckBox');
    expect(friendlyType('VisuFbSomethingNew', null)).toBe('VisuFbSomethingNew');
  });

  it('has typed position properties and no "Type of element"', () => {
    const rect = findType('Rectangle')!;
    expect(rect.properties.find((p) => p.path === 'Position.X')?.kind).toBe('int');
    expect(rect.properties.find((p) => p.path === 'State variables.Invisible')?.kind).toBe('expression');
    expect(getCatalog().types.every((t) => t.properties.every((p) => p.path !== 'Type of element'))).toBe(true);
  });
});

describe('prepareAddElements', () => {
  it('turns shortcuts into property paths and keeps expressions verbatim', () => {
    const [e] = prepareAddElements([{
      type: 'TextField', name: 'txtSince', x: 10, y: 20, width: 120, height: 20,
      text: "%t[yyyy.MM.dd HH:mm]",
      props: { 'Text variables.Text variable': 'stItem.dtSince', 'State variables.Invisible': 'stItem.udiCount = 0' },
    }]);
    expect(e.kind).toBe('template');
    expect(e.templateTypeName).toBe('VisuFbElemTextfield');
    expect(e.props).toEqual({
      'Text variables.Text variable': 'stItem.dtSince',
      'State variables.Invisible': 'stItem.udiCount = 0',
      'Element name': 'txtSince',
      'Position.X': 10, 'Position.Y': 20, 'Position.Width': 120, 'Position.Height': 20,
      'Texts.Text': '%t[yyyy.MM.dd HH:mm]',
    });
  });

  it('expands TextInput into TextField + WriteVariable with limits', () => {
    const [e] = prepareAddElements([{ type: 'TextInput', input: { min: 0, max: 100 } }]);
    expect(e.templateTypeName).toBe('VisuFbElemTextfield');
    expect(e.actions).toEqual([{ event: 'OnMouseClick', type: 'WriteVariable', useTextOutputVariable: true, min: 0, max: 100 }]);
  });

  it('maps builtin types to the VisualElementType enum', () => {
    const [e] = prepareAddElements([{ type: 'ellipse' }]);
    expect(e).toMatchObject({ kind: 'builtin', enumName: 'Ellipse' });
  });

  it('rejects unknown types, properties, wrong value types and style objects', () => {
    const p = problems(() => prepareAddElements([
      { type: 'ComboBoxX' },
      { type: 'Rectangle', props: { 'Position.Z': 1 } },
      { type: 'Rectangle', props: { 'Position.X': 'ten' } },
      { type: 'Rectangle', props: { 'Colors.Normal state.Fill color': 'red' } },
      { type: 'Rectangle', props: { 'Text properties.Horizontal alignment': 'MIDDLE' } },
    ]));
    expect(p[0]).toMatch(/unknown element type 'ComboBoxX'/);
    expect(p[1]).toMatch(/unknown property 'Position.Z'/);
    expect(p[2]).toMatch(/expects an integer/);
    expect(p[3]).toMatch(/style object/);
    expect(p[4]).toMatch(/expects one of LEFT, HCENTER, RIGHT/);
  });

  it('suggests close property paths', () => {
    const p = problems(() => prepareAddElements([{ type: 'Rectangle', props: { 'Invisible': 'x' } }]));
    expect(p[0]).toContain("'State variables.Invisible'");
  });

  it('rejects frame settings on non-frames and duplicate names', () => {
    const p = problems(() => prepareAddElements([
      { type: 'Button', name: 'a', frame: { references: ['VIS_X'] } },
      { type: 'Button', name: 'a' },
    ]));
    expect(p.some((x) => /only allowed on Frame/.test(x))).toBe(true);
    expect(p.some((x) => /used twice/.test(x))).toBe(true);
  });

  it('accepts a frame with an array element parameter', () => {
    const [e] = prepareAddElements([{
      type: 'Frame', name: 'row5',
      frame: { references: ['VIS_Row'], params: { stItem: 'GVL.astRows[5]' } },
      props: { 'State variables.Invisible': '5 > GVL.uiRowCount' },
    }]);
    expect(e.frame).toEqual({ references: ['VIS_Row'], params: { stItem: 'GVL.astRows[5]' } });
  });
});

describe('prepareUpdates', () => {
  it('accepts paths of any catalog type and requires a change', () => {
    const [u] = prepareUpdates([{ element: 'lamp', x: 5, props: { 'Variable': 'x' } }]);
    expect(u.props).toEqual({ Variable: 'x', 'Position.X': 5 });
    const p = problems(() => prepareUpdates([{ element: 'lamp' }, { element: 'lamp', x: 1 }]));
    expect(p.some((x) => /nothing to change/.test(x))).toBe(true);
    expect(p.some((x) => /listed twice/.test(x))).toBe(true);
  });

  it('allows clearing an expression with null only', () => {
    expect(() => prepareUpdates([{ element: 'a', props: { 'State variables.Invisible': null } }])).not.toThrow();
    const p = problems(() => prepareUpdates([{ element: 'a', props: { 'Position.X': null } }]));
    expect(p[0]).toMatch(/cannot be cleared/);
  });
});

describe('visu payload', () => {
  it('round-trips accented text through base64 utf-8', () => {
    const payload = { elements: [{ props: { 'Texts.Text': 'Őrült ű %d×' } }], dryRun: true };
    const b64 = encodeVisuPayload(payload);
    expect(b64).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(JSON.parse(Buffer.from(b64, 'base64').toString('utf8'))).toEqual(payload);
  });

  it('renders every visu script with its helpers and no leftover placeholders', () => {
    const sm = new ScriptManager(path.join(__dirname, '../../src/scripts'));
    const helpers = ['_text_utils', 'ensure_project_open', 'find_object_by_path', '_visu_utils'];
    for (const name of ['list_visualizations', 'get_visualization', 'create_visualization',
      'set_visualization_interface', 'add_visu_elements', 'update_visu_elements', 'delete_visu_elements']) {
      const script = sm.prepareScriptWithHelpers(name, {
        PROJECT_FILE_PATH: 'C:/p.project', VISU_PATH: 'Application/VIS_X', PARENT_PATH: '',
        PAYLOAD_B64: encodeVisuPayload({}), TEMPLATE_FILE: 'C:/t.export',
      }, helpers);
      expect(script, name).toContain('def vu_resolve_visu');
      expect(script, name).not.toMatch(/\{(PAYLOAD_B64|VISU_PATH|PROJECT_FILE_PATH|TEMPLATE_FILE|PARENT_PATH)\}/);
    }
  });

  it('calls only the project helper of the helper set the server passes', () => {
    // server.ts: read-only tools get require_project_open; set_visualization_interface
    // gets the read-only set when no declaration is given, so ensure_project_open
    // may only be called in its write branch.
    const sm = new ScriptManager(path.join(__dirname, '../../src/scripts'));
    const ro = ['_text_utils', 'require_project_open', 'find_object_by_path', '_visu_utils'];
    for (const name of ['list_visualizations', 'get_visualization', 'set_visualization_interface']) {
      const script = sm.prepareScriptWithHelpers(name, {
        PROJECT_FILE_PATH: 'C:/p.project', VISU_PATH: 'Application/VIS_X', PARENT_PATH: '',
        PAYLOAD_B64: encodeVisuPayload({}),
      }, ro);
      expect(script, name).toContain('def require_project_open');
      expect(script, name).not.toContain('def ensure_project_open');
      const body = script.slice(script.lastIndexOf('try:'));
      if (name === 'set_visualization_interface') {
        expect(body).toMatch(/if decl is None:\s+primary_project = require_project_open\(PROJECT_FILE_PATH\)\s+else:\s+primary_project = ensure_project_open\(/);
        expect(body.indexOf('ensure_project_open(')).toBeGreaterThan(body.indexOf('if decl is None:'));
      } else {
        expect(body, name).not.toContain('ensure_project_open(');
      }
    }
  });
});

describe('visu formatting', () => {
  const raw: RawElement = {
    uid: 'u1', index: 0, id: 3, typeName: 'VisuFbElemSimple', elementName: 'Rectangle', shape: 'VISU_ST_CIRCLE',
    name: 'lamp', x: 1, y: 2, width: 3, height: 4,
    properties: {
      'Position.X': 1, 'Type of element': 'VISU_ST_CIRCLE', 'Center.X': 12,
      'Color variables.Normal state.Fill color': 'SEL(a, 1, 2)',
      'State variables.Invisible': '',
      'Color variables.Toggle color': '<toggle/tap variable>',
      'Text properties.Horizontal alignment': 'HCENTER',
      'Colors.Normal state.Fill color': { complex: 'Style color' },
      'Unknown future prop': 'kept',
    },
  };

  it('drops defaults and dedicated fields, keeps set and unknown values', () => {
    const e = shapeElement(raw, false) as { type: string; properties: Record<string, unknown> };
    expect(e.type).toBe('Ellipse');
    expect(e.properties).toEqual({
      'Color variables.Normal state.Fill color': 'SEL(a, 1, 2)',
      'Unknown future prop': 'kept',
    });
  });

  it('includeDefaults lists everything except the dedicated fields', () => {
    const e = shapeElement(raw, true) as { properties: Record<string, unknown> };
    expect(Object.keys(e.properties)).toHaveLength(7);
    expect(e.properties['Center.X']).toBe(12);
  });

  it('leaves out the position of point based elements (no Position.*)', () => {
    const line = shapeElement({ ...raw, typeName: 'VisuFbElemLine', elementName: 'Line', shape: null, x: null, y: null, width: null, height: null }, false) as Record<string, unknown>;
    expect(line.type).toBe('Line');
    expect(line).not.toHaveProperty('x');
    expect(line).not.toHaveProperty('width');
    const rect = shapeElement(raw, false) as Record<string, unknown>;
    expect(rect).toMatchObject({ x: 1, y: 2, width: 3, height: 4 });
  });

  it('keeps the CODESYS TypeName of element types unknown to the tools', () => {
    const e = shapeElement({ ...raw, typeName: 'VisuFbElemMeter', shape: null }, false) as Record<string, unknown>;
    expect(e.type).toBe('VisuFbElemMeter');
    expect(e.typeName).toBe('VisuFbElemMeter');
  });

  it('formats index, dry runs, backups and the compile hint', () => {
    expect(formatVisuIndex([])).toBe('No visualizations found.');
    expect(formatVisuIndex([{ path: 'A/VIS', name: 'VIS', guid: 'g', elementCount: 2, hasInterface: true }]))
      .toContain('A/VIS (2 element(s), interface)');
    const add = formatAddResult({
      path: 'A/VIS', dryRun: true, saved: false, backup: null, compileRecommended: false,
      added: [{ uid: null, label: 'elements[0] (Button)', name: 'b', index: null, changes: [{ field: 'Texts.Text', old: null, new: 'Go' }] }],
    });
    expect(add).toContain('DRY RUN');
    expect(add).toContain('Would add elements[0] (Button) name=b');
    expect(add).not.toContain('Compile recommended');
    const upd = formatUpdateResult({
      path: 'A/VIS', dryRun: false, saved: true, backup: 'C:/b.export', compileRecommended: true,
      updated: [{ uid: 'u', element: 'lamp', changes: [{ field: 'Position.X', old: 1, new: 2 }] }],
    });
    expect(upd).toContain('Backup: C:/b.export');
    expect(upd).toContain('Position.X: 1 -> 2');
    expect(upd).toContain('Compile recommended');
    expect(upd).not.toContain('WARNING');
    const warned = formatUpdateResult({
      path: 'A/VIS', dryRun: false, saved: true, backup: 'b', compileRecommended: true,
      updated: [{ uid: 'u', element: 'm', changes: [
        { field: 'Scale.Main scale', old: 25, new: 30 },
        { field: 'Scale.Scale end', old: 100, new: 120, warning: 'changed by CODESYS, not requested' },
      ] }],
    });
    expect(warned).toContain('Scale.Scale end: 100 -> 120  WARNING: changed by CODESYS, not requested');
    expect(warned).toContain('WARNING: 1 value(s) differ from the request');
    const del = formatDeleteResult({
      path: 'A/VIS', dryRun: false, saved: true, backup: 'b', compileRecommended: true,
      removed: [{ uid: 'u', name: 'x', typeName: 'VisuFbCheckbox' }], remaining: 3,
    });
    expect(del).toContain('Removed x (CheckBox, uid=u)');
    const itf = formatInterfaceResult({
      path: 'A/VIS', dryRun: false, saved: true, backup: 'b', compileRecommended: true,
      old: 'VAR_IN_OUT\nEND_VAR', new: 'VAR_IN_OUT\n\tx : INT;\nEND_VAR', changed: true,
      refreshedFrames: [{ visualization: 'A/MAIN', element: 'e', name: 'fr', droppedParams: ['VIS.y := a'] }],
    }, false);
    expect(itf).toContain('Refreshed frame fr in A/MAIN; dropped params: VIS.y := a');
  });

  it('lists element types and the properties of one type', () => {
    expect(formatElementTypes()).toContain('- TextInput (preset');
    const cb = formatElementTypes('CheckBox');
    expect(cb).toContain('Variable: expression');
    expect(() => formatElementTypes('Nope')).toThrow(VisuValidationError);
  });
});
