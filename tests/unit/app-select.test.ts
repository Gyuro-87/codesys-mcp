/**
 * 0.24.0 (E4, T7-T9): which application a call is for (_app_select.py).
 * Runs under CPython against a fake project tree shaped like the one of
 * probe V5 (Device/Application, Device/App2, Device2/Application).
 */
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { describe, it, expect } from 'vitest';
import { ScriptManager } from '../../src/script-manager';

const SCRIPTS = path.join(__dirname, '..', '..', 'src', 'scripts');
const SRC = fs.readFileSync(path.join(SCRIPTS, '_app_select.py'), 'utf8');
const python = ['python', 'python3'].find((p) => spawnSync(p, ['--version']).status === 0);

const FAKES = `
unicode = str
def _to_unicode(s): return str(s)
class O(object):
    def __init__(self, name, parent=None, app=False, dev=False):
        self.name = name; self.parent = parent; self.is_application = app; self.guid = name + str(id(self))
        if dev: self.set_gateway_and_address = lambda *a: None
    def get_name(self): return self.name
class P(object):
    def __init__(self, objs, active=None): self.objs = objs; self._active = active; self.sets = 0
    def get_children(self, rec): return self.objs
    @property
    def active_application(self): return self._active
    @active_application.setter
    def active_application(self, v): self.sets += 1
d1 = O('Device', dev=True); pl1 = O('Plc Logic', d1); a1 = O('Application', pl1, app=True); a2 = O('App2', pl1, app=True)
d2 = O('Device2', dev=True); pl2 = O('Plc Logic', d2); a3 = O('Application', pl2, app=True)
MULTI = P([d1, pl1, a1, a2, d2, pl2, a3], active=a2)
SINGLE = P([d1, pl1, a1], active=a1)
def pick(project, name, default_active=False):
    global APPLICATION_NAME
    APPLICATION_NAME = name
    _AS_CACHE.clear()
    try:
        app = as_select(project, default_active)
        dev = as_device(project)
        return '%s|%s|%s' % (app.get_name() if app else None, dev.get_name() if dev else None, project.sets)
    except ValueError as e:
        return 'ERR ' + str(e)
`;

function py(expr: string): string {
  const r = spawnSync(python!, ['-I', '-c', `${SRC}\n${FAKES}\nprint(${expr})`], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim().split(/\r?\n/).pop()!; // the DEBUG line comes first
}
const UNFILLED = "'{' + 'APPLICATION_NAME' + '}'";

describe.skipIf(!python)('_app_select (0.24.0, T7-T9)', () => {
  it('T8: one application: no name needed', () => {
    expect(py(`pick(SINGLE, ${UNFILLED})`)).toBe('Application|Device|0');
    expect(py(`pick(SINGLE, '')`)).toBe('Application|Device|0');
  });

  it('T7: several applications without a name: an error with the list, the active one is not used', () => {
    expect(py(`pick(MULTI, ${UNFILLED})`)).toBe(
      "ERR The project has 3 applications: Device/Application, Device/App2, Device2/Application. Pass applicationName (e.g. 'Device/Application'); the IDE's active application is not used.");
  });

  it('T7: with a name: that application and its own device (not the first device)', () => {
    expect(py(`pick(MULTI, 'Device2/Application')`)).toBe('Application|Device2|0');
    expect(py(`pick(MULTI, 'device/app2')`)).toBe('App2|Device|0');
    expect(py(`pick(MULTI, 'App2')`)).toBe('App2|Device|0');
  });

  it('an ambiguous or unknown name is refused with the choices', () => {
    expect(py(`pick(MULTI, 'Application')`)).toBe(
      "ERR applicationName 'Application' is ambiguous: Device/Application, Device2/Application. Give the device too, e.g. 'Device/Application'.");
    expect(py(`pick(MULTI, 'Nope')`)).toContain("No application 'Nope' in the project. Applications: Device/Application, Device/App2, Device2/Application.");
  });

  it('compile_project without a name keeps the active application', () => {
    expect(py(`pick(MULTI, '', True)`)).toBe('App2|Device|0');
  });

  it('T9: no script sets the active application', () => {
    const bad = fs.readdirSync(SCRIPTS).filter((f) => f.endsWith('.py'))
      .filter((f) => /\.active_application\s*=(?!=)/.test(fs.readFileSync(path.join(SCRIPTS, f), 'utf8')));
    expect(bad).toEqual([]);
  });
});

describe('applicationName placeholder', () => {
  it('is filled with an escaped value, and left unfilled reads as "not given"', () => {
    const sm = new ScriptManager();
    const filled = sm.interpolate(SRC, { APPLICATION_NAME: "Dev'x/App" });
    expect(filled).toContain(`APPLICATION_NAME = "Dev\\'x/App"`);
    expect(SRC).toContain(`APPLICATION_NAME = "{APPLICATION_NAME}"`);
    expect(SRC).toContain(`if n == '{' + 'APPLICATION_NAME' + '}':`);
  });
});

describe('appRefusal', () => {
  it('takes the APP_ERROR line only', async () => {
    const { appRefusal } = await import('../../src/online-values');
    expect(appRefusal("DEBUG: x\nAPP_ERROR: No application 'x' in the project. Applications: D/A.\nTraceback ...\nSCRIPT_ERROR: ...")).toBe("No application 'x' in the project. Applications: D/A.");
    expect(appRefusal('SCRIPT_ERROR: other')).toBeNull();
  });
});

describe('helper lists with _app_select', () => {
  it('always include _text_utils before it (_to_unicode)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'server.ts'), 'utf8');
    const lists = src.match(/\[[^\[\]]*'_app_select'[^\[\]]*\]/g) ?? [];
    expect(lists.length).toBeGreaterThan(5);
    for (const l of lists) {
      expect(l, l).toContain("'_text_utils'");
      expect(l.indexOf("'_text_utils'"), l).toBeLessThan(l.indexOf("'_app_select'"));
    }
  });
});
