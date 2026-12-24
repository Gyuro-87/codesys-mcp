import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { prepareAddElements, prepareUpdates, findType, VisuValidationError } from '../../src/visu';

const problems = (fn: () => unknown): string[] => {
  try {
    fn();
    return [];
  } catch (e) {
    if (e instanceof VisuValidationError) return e.problems;
    throw e;
  }
};

describe('Use gradient color / Radius setting', () => {
  it('lists Use gradient color on the types that have it', () => {
    for (const t of ['Rectangle', 'RoundedRectangle', 'Ellipse', 'Polygon', 'Polyline', 'BezierCurve', 'Button', 'Pie']) {
      expect(findType(t)!.properties.map((p) => p.path), t).toContain('Use gradient color');
    }
    expect(findType('Line')!.properties.map((p) => p.path)).not.toContain('Use gradient color');
  });

  it('accepts gradient and radius settings, validates the radius enum', () => {
    const [b, r] = prepareAddElements([
      { type: 'Button', props: { 'Use gradient color': true } },
      { type: 'RoundedRectangle', props: { 'Radius setting.Radius': 'VISU_ST_EXPLICIT', 'Radius setting.Value': 20 } },
    ]);
    expect(b.props['Use gradient color']).toBe(true);
    expect(r.props['Radius setting.Value']).toBe(20);
    expect(problems(() => prepareAddElements([{ type: 'RoundedRectangle', props: { 'Radius setting.Radius': 'ROUND' } }]))[0]).toContain('VISU_ST_EXPLICIT');
    expect(problems(() => prepareAddElements([{ type: 'Rectangle', props: { 'Radius setting.Value': 5 } }]))[0]).toContain('unknown property');
    expect(prepareUpdates([{ element: 'btn', props: { 'Use gradient color': false } }])).toHaveLength(1);
  });

  it('orders radius type and value, writes the gradient through the member list', () => {
    const utils = fs.readFileSync(path.join(__dirname, '../../src/scripts/_visu_utils.py'), 'utf8');
    // vu_prop_order: Radius before Value, except when leaving VISU_ST_EXPLICIT.
    expect(utils).toMatch(/def vu_prop_order\(props\):/);
    expect(utils).toMatch(/if r in paths and v in paths and props\[r\] != u"VISU_ST_EXPLICIT":/);
    expect(utils).toMatch(/for path in vu_scale_order\(elem, props, vu_prop_order\(props\), label\):/);
    expect(utils).toContain('vu_lazy_write(visu, elem, path, value)');
    expect(utils).toMatch(/u"Use gradient color": \(u"m_bUseGradient", False\)/);
  });

  it('watcher removes unreadable command files', () => {
    const watcher = fs.readFileSync(path.join(__dirname, '../../src/scripts/watcher.py'), 'utf8');
    const readErr = watcher.slice(watcher.indexOf('except Exception as read_err:'), watcher.indexOf('# Cross-thread communication'));
    expect(readErr).toContain('_remove_command_files(command_path, request_id)');
  });
});
