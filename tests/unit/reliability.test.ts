/**
 * 0.23.0 reliability (dev/SPEC_RELIABILITY.md step 1): unsaved changes on
 * shutdown and project switching, unreadable results, tool names in context.
 * The IronPython parts run here under CPython against a fake scriptengine.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { parseUnsavedLine, unsavedScript } from '../../src/launcher';
import { unreadableResultText } from '../../src/result-parser';
import { currentTool, runInTool, tagToolHandlers } from '../../src/call-context';

const SRC = path.join(__dirname, '..', '..', 'src');
const SCRIPTS = path.join(SRC, 'scripts');

/** Fake scriptengine: projects with path / dirty / save / close, events recorded in LOG. */
const FAKE_SE = `
import sys, types
LOG = []
class Proj(object):
    def __init__(self, path, dirty=False, save_error=None, apps=None):
        self.path = path; self.dirty = dirty; self.save_error = save_error; self.apps = apps or []
    def save(self):
        if self.save_error: raise IOError(self.save_error)
        LOG.append('save ' + self.path); self.dirty = False
    def close(self):
        LOG.append('close ' + self.path); PROJECTS.remove(self)
        if se.projects.primary is self: se.projects.primary = None
    def get_children(self, rec):
        return self.apps
class App(object):
    is_application = True
    def __init__(self, name, logged): self.name = name; self.logged = logged
    def get_name(self): return self.name
class OA(object):
    def __init__(self, app):
        if app.logged == 'raise': raise RuntimeError('Stack empty.\\n   at OnlineManager')
        self.is_logged_in = app.logged
PROJECTS = []
class Projects(object):
    primary = None
    @property
    def all(self): return list(PROJECTS)
    # like ScriptProjects on SP20 P5: not iterable, only .all (a live /mcp found list(se.projects))
    def open(self, p, update_flags=None):
        if 'missing' in p or 'broken' in p: raise IOError('cannot open ' + p)
        pr = Proj(p); PROJECTS.append(pr); se.projects.primary = pr; LOG.append('open ' + p); return pr
class System(object):
    def exit(self): LOG.append('exit')
se = types.ModuleType('scriptengine')
se.projects = Projects()
se.system = System()
se.online = types.SimpleNamespace(create_online_application=lambda app: OA(app))
se.VersionUpdateFlags = types.SimpleNamespace(NoUpdates=1, SilentMode=2)
sys.modules['scriptengine'] = se
def with_executor(fn, *args):
    return fn(*args)
def emit_result(d):
    import json
    print('### RESULT_JSON ###'); print(json.dumps(d)); print('### END_RESULT_JSON ###')
`;

function runPython(body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-rel-'));
  const file = path.join(dir, 't.py');
  fs.writeFileSync(file, `${FAKE_SE}\n${body}\nprint('LOG=' + '|'.join(LOG))\n`);
  try {
    return execFileSync('python', [file], { encoding: 'utf8' });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return `${e.stdout ?? ''}\nSTDERR:${e.stderr ?? ''}`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Run unsavedScript in-process: sys.exit is caught so LOG is printed. */
function runUnsaved(setup: string, opts: { save: boolean; quit: boolean; guard: boolean; answerFile?: string }): { out: string; log: string } {
  const script = unsavedScript(opts).replace(/\nsys\.exit\(0\)\n?$/, '\n');
  const out = runPython(`${setup}\n${script}`);
  return { out, log: out.match(/^LOG=(.*)$/m)?.[1] ?? '' };
}

describe('shutdown: unsaved check and quit script (spec 2.1)', () => {
  const two = `PROJECTS.extend([Proj('C:/a.project', dirty=True), Proj('C:/lib.library')])`;

  it('refuse / keep: nothing is closed while a project is unsaved, the project is named', () => {
    const { out, log } = runUnsaved(two, { save: false, quit: true, guard: true });
    expect(parseUnsavedLine(out)).toEqual({ unsaved: ['C:/a.project'], saved: [], saveError: null, kept: true, loggedIn: [] });
    expect(log).toBe('');
  });

  it('refuse / keep without unsaved changes closes everything and exits', () => {
    const { out, log } = runUnsaved(`PROJECTS.extend([Proj('C:/a.project')])`, { save: false, quit: true, guard: true });
    expect(parseUnsavedLine(out)?.kept).toBe(false);
    expect(log).toBe('close C:/a.project|exit');
  });

  it('save: saves the unsaved project, then closes', () => {
    const { out, log } = runUnsaved(two, { save: true, quit: true, guard: false });
    expect(parseUnsavedLine(out)).toMatchObject({ unsaved: ['C:/a.project'], saved: ['C:/a.project'], kept: false });
    expect(log).toBe('save C:/a.project|close C:/a.project|close C:/lib.library|exit');
  });

  it('save: a failed save closes nothing', () => {
    const { out, log } = runUnsaved(`PROJECTS.extend([Proj('C:/a.project', dirty=True, save_error='disk full')])`, { save: true, quit: true, guard: false });
    const ans = parseUnsavedLine(out);
    expect(ans?.kept).toBe(true);
    expect(ans?.saveError).toMatch(/C:\/a.project: disk full/);
    expect(log).toBe('');
  });

  it('discard: closes without saving', () => {
    const { log } = runUnsaved(two, { save: false, quit: true, guard: false });
    expect(log).toBe('close C:/a.project|close C:/lib.library|exit');
  });

  it('a project whose dirty flag cannot be read counts as unsaved', () => {
    const setup = `class Odd(Proj):\n    @property\n    def dirty(self): raise RuntimeError('no')\n    @dirty.setter\n    def dirty(self, v): pass\nPROJECTS.append(Odd('C:/odd.project'))`;
    const { out } = runUnsaved(setup, { save: false, quit: false, guard: false });
    expect(parseUnsavedLine(out)?.unsaved).toEqual(['C:/odd.project']);
  });

  it('logged in to a PLC: nothing is closed in any mode, the application is named (0.23.1, F4)', () => {
    const logged = `PROJECTS.extend([Proj('C:/a.project')])\ndef _mcp_logged_in(): return ['Application']`;
    for (const opts of [
      { save: false, quit: true, guard: true },   // keep / refuse
      { save: false, quit: true, guard: false },  // discard
    ]) {
      const { out, log } = runUnsaved(logged, opts);
      expect(parseUnsavedLine(out)).toMatchObject({ kept: true, loggedIn: ['Application'] });
      expect(log).toBe('');
    }
    const saved = runUnsaved(`PROJECTS.extend([Proj('C:/a.project', dirty=True)])\ndef _mcp_logged_in(): return ['Application']`,
      { save: true, quit: true, guard: false });
    expect(parseUnsavedLine(saved.out)).toMatchObject({ kept: true, saved: ['C:/a.project'], loggedIn: ['Application'] });
    expect(saved.log).toBe('save C:/a.project');
  });

  it('a login state that cannot be read counts as logged in; outside CODESYS (no .NET) the list is empty', () => {
    const { out, log } = runUnsaved(`PROJECTS.extend([Proj('C:/a.project')])\ndef _mcp_logged_in(): return ['unknown (boom)']`, { save: false, quit: true, guard: true });
    expect(parseUnsavedLine(out)?.kept).toBe(true);
    expect(log).toBe('');
    const plain = runUnsaved(`PROJECTS.extend([Proj('C:/a.project')])`, { save: false, quit: true, guard: true });
    expect(parseUnsavedLine(plain.out)).toMatchObject({ kept: false, loggedIn: [] });
  });

  it('the script is ASCII only (IronPython 2.7 without a coding header)', () => {
    for (const o of [true, false]) expect(/^[\x00-\x7f]*$/.test(unsavedScript({ save: o, quit: o, guard: o }))).toBe(true);
  });

  it('the answer also goes to a file before CODESYS is closed (the result never comes when the script quits)', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ans-')), 'shutdown-answer.json');
    const { out, log } = runUnsaved(`PROJECTS.extend([Proj('C:/a.project', dirty=True)])`, { save: true, quit: true, guard: false, answerFile: f });
    expect(log).toBe('save C:/a.project|close C:/a.project|exit');
    expect(JSON.parse(fs.readFileSync(f, 'utf8'))).toEqual({ unsaved: ['C:/a.project'], saved: ['C:/a.project'], saveError: null, kept: false, loggedIn: [] });
    expect(parseUnsavedLine(out)?.saved).toEqual(['C:/a.project']);
  });

  it('parseUnsavedLine: null without the line or with bad JSON', () => {
    expect(parseUnsavedLine('SCRIPT_SUCCESS')).toBeNull();
    expect(parseUnsavedLine('UNSAVED_JSON: {bad')).toBeNull();
  });
});

describe('project switching (spec 2.4)', () => {
  const helpers = ['_project_switch.py', 'ensure_project_open.py'].map((f) => fs.readFileSync(path.join(SCRIPTS, f), 'utf8')).join('\n');
  const withFile = (p: string) => p; // paths below exist only for the open checks that need them
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-proj-'));
  const A = path.join(tmp, 'A.project').replace(/\\/g, '/');
  const B = path.join(tmp, 'B.project').replace(/\\/g, '/');
  fs.writeFileSync(A, '');
  fs.writeFileSync(B, '');

  function openProject(setup: string, target: string, unsaved = ''): string {
    const script = fs.readFileSync(path.join(SCRIPTS, 'open_project.py'), 'utf8')
      .replace('{UNSAVED}', unsaved).replace(/^PROJECT_FILE_PATH = .*$/m, '');
    return runPython(`${helpers.replace('{PROJECT_FILE_PATH}', withFile(target))}\n${setup}\ntry:\n${script.split('\n').map((l) => '    ' + l).join('\n')}\nexcept SystemExit:\n    pass`);
  }
  const primaryA = (extra = '') => `pa = Proj('${A}'${extra}); PROJECTS.append(pa); se.projects.primary = pa`;

  it('open_project closes a saved, not logged-in project and names both', () => {
    const out = openProject(primaryA(), B);
    expect(out).toMatch(/SCRIPT_SUCCESS/);
    expect(out).toContain(`"previous": "${A}"`);
    expect(out).toMatch(/LOG=close .*A\.project\|open .*B\.project/);
  });

  it('open_project refuses an unsaved project; save and discard work', () => {
    const refused = openProject(primaryA(', dirty=True'), B);
    expect(refused).toMatch(/SCRIPT_ERROR: PROJECT_UNSAVED: .*A\.project' has unsaved changes/);
    expect(refused).toMatch(/^LOG=$/m);
    expect(openProject(primaryA(', dirty=True'), B, 'save')).toMatch(/"released": "saved".*LOG=save .*A\.project\|close .*\|open .*B\.project/s);
    expect(openProject(primaryA(', dirty=True'), B, 'discard')).toMatch(/"released": "discarded".*LOG=close .*A\.project\|open /s);
  });

  it('open_project refuses while the open project is logged in, also with discard', () => {
    const out = openProject(primaryA(", apps=[App('Application', True)]"), B, 'discard');
    expect(out).toMatch(/SCRIPT_ERROR: PROJECT_LOGGED_IN: .*application Application\).*disconnect_from_device/);
    expect(out).toMatch(/LOG=$/m);
  });

  it('open_project: a login state that cannot be read counts as logged in, and the error says so', () => {
    const out = openProject(primaryA(", apps=[App('Application', 'raise')]"), B, 'discard');
    expect(out).toMatch(/SCRIPT_ERROR: PROJECT_LOGGED_IN: could not check whether '.*A\.project' is logged in to a PLC \(Application: Stack empty\.\), so it counts as logged in\..*nothing was closed/);
    expect(out).toMatch(/LOG=$/m);
    // close_project follows the same rule
    const close = fs.readFileSync(path.join(SCRIPTS, 'close_project.py'), 'utf8').replace(/^PROJECT_FILE_PATH = .*$/m, '').replace('{UNSAVED}', '');
    const closed = runPython(`${helpers.replace('{PROJECT_FILE_PATH}', A)}\n${primaryA(", apps=[App('Application', 'raise')]")}\ntry:\n${close.split('\n').map((l) => '    ' + l).join('\n')}\nexcept SystemExit:\n    pass`);
    expect(closed).toMatch(/SCRIPT_ERROR: PROJECT_LOGGED_IN: could not check/);
    expect(closed).toMatch(/LOG=$/m);
  });

  it('open_project: a file that cannot be opened brings the previous project back', () => {
    const broken = path.join(tmp, 'broken.project').replace(/\\/g, '/');
    fs.writeFileSync(broken, '');
    const out = openProject(primaryA(), broken);
    expect(out).toMatch(/SCRIPT_ERROR: Could not open .*broken\.project.*A\.project' is open again/);
    expect(out).toMatch(/LOG=close .*A\.project\|open .*A\.project/);
  });

  it('open_project: a missing file is refused before anything is closed', () => {
    const out = openProject(primaryA(), path.join(tmp, 'missing.project').replace(/\\/g, '/'));
    expect(out).toMatch(/SCRIPT_ERROR: Project file not found/);
    expect(out).toMatch(/LOG=$/m);
  });

  it('ensure_project_open never switches: another open project fails at once', () => {
    const out = runPython(`${helpers}\n${primaryA()}\ntry:\n    ensure_project_open('${B}')\nexcept RuntimeError as e:\n    print('ERR ' + str(e))`);
    expect(out).toMatch(/ERR PROJECT_MISMATCH: the open project is '.*A\.project', the call asked for '.*B\.project'.*Use open_project/);
    expect(out).toMatch(/LOG=$/m);
  });

  it('ensure_project_open opens the project when none is open', () => {
    const out = runPython(`${helpers}\nprint(ensure_project_open('${B}').path)`);
    expect(out).toContain(B);
  });
});

describe('unreadable results (R3)', () => {
  it('the reply names the reason and, for changing tools, asks to check', () => {
    expect(unreadableResultText('No RESULT_JSON block found in script output.', false))
      .toBe('The script ran, but its result could not be read: No RESULT_JSON block found in script output.');
    expect(unreadableResultText('x', true)).toMatch(/may have been made; check it/);
  });

  it('no handler answers a readable failure or an unreadable success with an empty text', () => {
    const files = fs.readdirSync(SRC).filter((f) => f.endsWith('.ts')).map((f) => path.join(SRC, f));
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      expect(text, f).not.toMatch(/formatToolResponse\(\s*\w+\s*,\s*''\s*\)/);
      expect(text, f).not.toMatch(/output details unavailable/);
      // every failed RESULT_JSON parse returns an error reply
      for (const m of text.matchAll(/if \(!parsed\.ok[^)]*\)\s*(?:\{\s*)?return ([^;]+);/g)) {
        expect(m[1], `${f}: ${m[0]}`).toMatch(/unreadableResponse|unreadableResultText|isError: true|, true\)$/);
      }
    }
  });
});

/** Tools that change the project or files; an unreadable result must say the change may have been made. */
const MUTATING_TOOLS = [
  'open_project', 'close_project', 'create_project', 'create_or_replace_pou', 'replace_in_pou',
  'set_textlist', 'set_start_visualization', 'create_visualization', 'set_visualization_interface',
  'add_visu_elements', 'update_visu_elements', 'delete_visu_elements', 'rename_object', 'rename_variable',
  'import_source_mirror', 'import_plcopen_xml', 'rename_symbol', 'create_project_archive', 'remove_library',
  'configure_task',
];

/** Handler source of each tool registered in server.ts (from its registration to the next one). */
function toolBlocks(): Map<string, string> {
  const src = fs.readFileSync(path.join(SRC, 'server.ts'), 'utf8');
  const starts = [...src.matchAll(/s\.(?:tool|registerTool)\(\s*'([a-z_]+)'/g)].map((m) => ({ name: m[1], at: m.index! }));
  const blocks = new Map<string, string>();
  starts.forEach((st, i) => blocks.set(st.name, src.slice(st.at, i + 1 < starts.length ? starts[i + 1].at : src.length)));
  return blocks;
}

/** Body of a helper function / arrow const in server.ts. */
function helperBody(name: string): string {
  const src = fs.readFileSync(path.join(SRC, 'server.ts'), 'utf8');
  const at = src.search(new RegExp(`(?:function ${name}\\b|const ${name} = )`));
  expect(at, name).toBeGreaterThan(0);
  return src.slice(at, src.indexOf('\n  }', at) + 4);
}

describe('unreadable results of changing tools', () => {
  const NEVER_CHANGING = /unreadable(?:Response|ResultText)\([^;]*?,\s*false\s*\)/;
  const RAW_PARSE_ERROR = /text: parsed\.error \}|`Could not parse the result/;

  it('no changing tool answers an unreadable result as if nothing could have changed', () => {
    const blocks = toolBlocks();
    for (const t of MUTATING_TOOLS) {
      const b = blocks.get(t);
      expect(b, `tool ${t} not found in server.ts`).toBeDefined();
      expect(b!, t).not.toMatch(NEVER_CHANGING);
      expect(b!, t).not.toMatch(RAW_PARSE_ERROR);
    }
    // shared helpers of changing tools
    for (const h of ['runVisu', 'runRefactorRename']) {
      expect(helperBody(h), h).not.toMatch(NEVER_CHANGING);
      expect(helperBody(h), h).not.toMatch(RAW_PARSE_ERROR);
    }
  });

  it('a dry run may say nothing was changed: the flag follows dryRun', () => {
    const blocks = toolBlocks();
    for (const t of ['create_or_replace_pou', 'remove_library', 'configure_task', 'set_textlist']) {
      expect(blocks.get(t)!, t).toMatch(/unreadableResponse\(parsed\.error, !args\.dryRun\)/);
    }
    expect(helperBody('runRefactorRename')).toMatch(/unreadableResponse\(parsed\.error, !payload\.dryRun\)/);
    for (const t of ['set_start_visualization', 'create_visualization', 'add_visu_elements', 'update_visu_elements', 'delete_visu_elements']) {
      expect(blocks.get(t)!, t).toMatch(/!args\.dryRun\s*\)/);
    }
  });
});

describe('tool name in context', () => {
  it('handlers registered through tool() / registerTool() see their tool name', async () => {
    const seen: string[] = [];
    const fake = {
      handlers: [] as Array<() => Promise<void>>,
      tool(_n: string, ..._rest: unknown[]) { this.handlers.push(_rest[_rest.length - 1] as () => Promise<void>); },
      registerTool(_n: string, _c: unknown, h: () => Promise<void>) { this.handlers.push(h); },
    };
    tagToolHandlers(fake);
    fake.tool('compile_project', 'desc', {}, async () => { await Promise.resolve(); seen.push(currentTool()); });
    fake.registerTool('confirm_online_action', {}, async () => { seen.push(currentTool()); });
    for (const h of fake.handlers) await h();
    expect(seen).toEqual(['compile_project', 'confirm_online_action']);
    expect(currentTool()).toBe('server');
    expect(runInTool('x', () => currentTool())).toBe('x');
  });
});
