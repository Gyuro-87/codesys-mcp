import { describe, it, expect } from 'vitest';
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

const URL = "'http://192.0.2.10/stream.html'";

describe('WebBrowser element', () => {
  it('is a template type with the control variable paths', () => {
    const t = findType('WebBrowser');
    expect(t?.source).toBe('template');
    expect(t?.typeName).toBe('VisuFbWebBrowser');
    const paths = t!.properties.map((p) => p.path);
    for (const p of ['Control variables.URL', 'Control variables.Show', 'Control variables.Back', 'Control variables.Forward']) {
      expect(paths).toContain(p);
    }
  });

  it('maps url/show shortcuts and defaults Show to TRUE', () => {
    const [a, b, c] = prepareAddElements([
      { type: 'WebBrowser', name: 'web1', url: URL },
      { type: 'WebBrowser', name: 'web2', url: 'GVL.sUrl', show: 'GVL.xShow' },
      { type: 'WebBrowser', name: 'web3', url: URL, show: false },
    ]);
    expect(a.kind).toBe('template');
    expect(a.templateTypeName).toBe('VisuFbWebBrowser');
    expect(a.props['Control variables.URL']).toBe(URL);
    expect(a.props['Control variables.Show']).toBe('TRUE');
    expect(b.props['Control variables.Show']).toBe('GVL.xShow');
    expect(c.props['Control variables.Show']).toBe('FALSE');
  });

  it('keeps an explicit Show given through props', () => {
    const [a] = prepareAddElements([{ type: 'WebBrowser', props: { 'Control variables.Show': 'xCam' } }]);
    expect(a.props['Control variables.Show']).toBe('xCam');
  });

  it('rejects double-quoted and unquoted literal URLs', () => {
    const dq = problems(() => prepareAddElements([{ type: 'WebBrowser', url: '"http://host/x"' }]));
    expect(dq[0]).toContain('single quotes');
    expect(dq[0]).toContain("'http://host/x'");
    const bare = problems(() => prepareAddElements([{ type: 'WebBrowser', url: 'http://host/x' }]));
    expect(bare[0]).toContain('does not compile');
    expect(problems(() => prepareUpdates([{ element: 'web1', url: '"https://h"' }]))[0]).toContain('single quotes');
    expect(prepareUpdates([{ element: 'web1', url: URL }])[0].props['Control variables.URL']).toBe(URL);
  });

  it('refuses url on element types without it', () => {
    expect(problems(() => prepareAddElements([{ type: 'Rectangle', url: URL }]))[0]).toContain("unknown property 'Control variables.URL'");
  });
});
