/**
 * 0.23.1: the scripting login(OnlineChangeOption.Keep) does an online change
 * when the project differs from the PLC (SP20 P5, finding F1 in
 * dev/SPEC_RELIABILITY.md). connect_to_device and the state read of
 * download_to_device log in through login_without_transfer instead.
 * The helpers run here under CPython against fakes of the IDE internals.
 */
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { describe, it, expect } from 'vitest';

const SCRIPTS = path.join(__dirname, '..', '..', 'src', 'scripts');
const python = ['python', 'python3'].find((p) => spawnSync(p, ['--version']).status === 0);

function pyFunctions(file: string, names: string[]): string {
  const src = fs.readFileSync(path.join(SCRIPTS, file), 'utf8');
  return names.map((n) => {
    const start = src.indexOf(`def ${n}(`);
    if (start < 0) throw new Error(`${n} not found in ${file}`);
    const end = src.indexOf('\ndef ', start + 1);
    return src.slice(start, end === -1 ? undefined : end);
  }).join('\n');
}

const FAKES = `
unicode = str
_ZERO_ID = u'00000000-0000-0000-0000-000000000000'
LOG = []
def with_executor(fn, *args):
    return fn(*args)
class Ioa(object):
    def __init__(self, logged=False, ok=True, code='c1', data='d1'):
        self.IsLoggedIn = logged; self.ok = ok; self.CodeId = code; self.DataId = data
    def Login(self, test):
        LOG.append('Login(%s)' % test)
        if self.ok: self.IsLoggedIn = True
        return self.ok
class Cc(object):
    def __init__(self, code, data): self.CodeId = code; self.DataId = data
class Lm(object):
    def __init__(self, cc): self.cc = cc
    def GetCompileContext(self, guid): return self.cc
class Om(object):
    def __init__(self, ioa): self.ioa = ioa
    def GetApplication(self, guid): return self.ioa
class App(object):
    guid = 'g'
    def get_name(self): return 'Application'
    def generate_code(self): LOG.append('generate_code')
`;

function run(body: string): string {
  const code = `${FAKES}\n${pyFunctions('ensure_online_connection.py', ['compare_plc_code', 'login_without_transfer', 'code_check_line'])}\n${body}\nprint('LOG=' + '|'.join(LOG))\n`;
  const r = spawnSync(python!, ['-I', '-c', code], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
}

describe.skipIf(!python)('login_without_transfer (0.23.1, F1)', () => {
  it('logs in with the IDE login, never transfers, and reports the same code', () => {
    const out = run(`
res = login_without_transfer(App(), (Om(Ioa()), Lm(Cc('c1', 'd1'))))
print(code_check_line(res))
`);
    expect(out).toMatch(/Code: the project code is the code on the PLC\./);
    expect(out).toMatch(/LOG=Login\(False\)\|generate_code/);
  });

  it('a different project: logged in, nothing transferred, the reply says so', () => {
    const out = run(`
res = login_without_transfer(App(), (Om(Ioa(code='plc')), Lm(Cc('project', 'd1'))))
print(res['same'], res['plc'], res['project'])
print(code_check_line(res))
`);
    expect(out).toMatch(/False plc project/);
    expect(out).toMatch(/differs from the code on the PLC; nothing was transferred/);
  });

  it('only the data id differs: counts as different', () => {
    const out = run(`print(login_without_transfer(App(), (Om(Ioa()), Lm(Cc('c1', 'other'))))['same'])`);
    expect(out).toMatch(/^False$/m);
  });

  it('already logged in: no second login', () => {
    const out = run(`login_without_transfer(App(), (Om(Ioa(logged=True)), Lm(Cc('c1', 'd1'))))`);
    expect(out).toMatch(/LOG=generate_code$/m);
  });

  it('a failed login raises and says nothing was transferred', () => {
    const out = run(`
try:
    login_without_transfer(App(), (Om(Ioa(ok=False)), Lm(Cc('c1', 'd1'))))
except RuntimeError as e:
    print('ERR', e)
`);
    expect(out).toMatch(/ERR Login to 'Application' failed; nothing was transferred to the PLC\./);
  });

  it('without the internals there is no login at all (no fallback to Keep)', () => {
    const out = run(`
def ol_internals():
    raise RuntimeError('OnlineManager internals not reachable in this CODESYS version')
try:
    login_without_transfer(App())
except RuntimeError as e:
    print('ERR', e)
`);
    expect(out).toMatch(/ERR OnlineManager internals not reachable[\s\S]*Not logged in[\s\S]*Online -> Login/);
    expect(out).toMatch(/LOG=$/m);
  });

  it('a project that does not compile or a PLC without code id: not compared', () => {
    const out = run(`
print(code_check_line(login_without_transfer(App(), (Om(Ioa()), Lm(None)))))
print(code_check_line(login_without_transfer(App(), (Om(Ioa(code=_ZERO_ID)), Lm(Cc('c1', 'd1'))))))
`);
    expect(out).toMatch(/Code: not compared \(the project does not compile\); nothing was transferred\./);
    expect(out).toMatch(/Code: not compared \(the PLC reported no code id\); nothing was transferred\./);
  });
});

describe('no script logs in with OnlineChangeOption.Keep', () => {
  it('login calls never pass Keep (it does an online change on SP20 P5)', () => {
    const offenders: string[] = [];
    for (const f of fs.readdirSync(SCRIPTS).filter((n) => n.endsWith('.py'))) {
      fs.readFileSync(path.join(SCRIPTS, f), 'utf8').split(/\r?\n/).forEach((line, i) => {
        const code = line.replace(/#.*$/, '');
        // with_executor(x.login, ...Keep, ...) and x.login(...Keep...)
        if (/\.login\s*,\s*[\w.]*Keep/.test(code) || /\.login\([^)]*Keep/.test(code)) offenders.push(`${f}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
