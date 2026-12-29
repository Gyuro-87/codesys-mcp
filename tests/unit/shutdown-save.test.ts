import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodesysLauncher, SAVE_TIMEOUT_MS, STOPPING_SIGNAL } from '../../src/launcher';
import { StillRunningError, DialogPendingError } from '../../src/ipc';

/** A launcher in state 'ready' whose IPC answers the quit script with `answer`. */
function readyLauncher(answer: (script: string, timeoutMs?: number) => Promise<unknown>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmcp-shut-'));
  const l = new CodesysLauncher({ codesysPath: 'C:/x/CODESYS.exe', profileName: 'P' } as never);
  const calls: Array<{ timeoutMs?: number }> = [];
  const anyL = l as unknown as Record<string, unknown>;
  anyL.state = 'ready';
  anyL.ipcDir = dir;
  anyL.pid = 4242;
  anyL.isRunning = () => true;
  anyL.ipcClient = {
    sendCommand: (s: string, t?: number) => { calls.push({ timeoutMs: t }); return answer(s, t); },
    sendTerminate: async () => undefined,
    cleanup: async () => undefined,
  };
  return { l, calls, dir };
}

const running = { requestId: 'r1', tool: 'shutdown_codesys', startedAt: Date.now() - 120_000, timeoutMs: SAVE_TIMEOUT_MS };

describe("shutdown_codesys(unsaved: 'save'): own time limit for saving", () => {
  it('saving gets 120 s; the check alone keeps its short limit', async () => {
    const save = readyLauncher(async () => { throw new StillRunningError(running); });
    await save.l.shutdown('save');
    expect(save.calls[0].timeoutMs).toBe(120_000);
    const refuse = readyLauncher(async () => ({ success: true, output: 'UNSAVED_JSON: {"unsaved": ["C:/a.project"], "saved": [], "saveError": null, "kept": true}\nSCRIPT_SUCCESS', error: '', timestamp: 0 }));
    await refuse.l.shutdown('refuse');
    expect(refuse.calls[0].timeoutMs).toBe(15_000);
  });

  it('when saving outlives the limit: "still saving, then CODESYS closes", not "stays open", no discard offer', async () => {
    const { l, dir } = readyLauncher(async () => { throw new StillRunningError(running); });
    const o = await l.shutdown('save');
    expect(o.closed).toBe(false);
    expect(o.pending).toBe('save');
    expect(o.note).toMatch(/Saving is still running in CODESYS after 120 s\. When it ends, CODESYS closes the projects and quits by itself/);
    expect(o.note).not.toMatch(/stays open|discard/i);
    // nothing was terminated or killed, and the stop marker is gone
    expect(fs.existsSync(path.join(dir, STOPPING_SIGNAL))).toBe(false);
    expect((l as unknown as { state: string }).state).toBe('ready');
  });

  it('a dialog that holds the saving is named; still no discard offer', async () => {
    const { l } = readyLauncher(async () => { throw new DialogPendingError(running, 'CODESYS dialog is open: Save - Overwrite? [Yes / No]'); });
    const o = await l.shutdown('save');
    expect(o.pending).toBe('save');
    expect(o.note).toMatch(/Saving waits for a dialog in CODESYS \(CODESYS dialog is open: Save - Overwrite\? \[Yes \/ No\]\)/);
    expect(o.note).not.toMatch(/discard|pending in CODESYS and runs/i);
  });

  it('the server reply for a pending save does not offer discard', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'server.ts'), 'utf8');
    const at = src.indexOf("outcome.pending === 'save'");
    expect(at).toBeGreaterThan(0);
    const reply = src.slice(at, src.indexOf('};', at));
    expect(reply).toMatch(/Not closed yet/);
    expect(reply).not.toMatch(/discard/);
  });

  it('CODESYS quit from the script before its result came: the reply still names what was saved', async () => {
    let alive = true;
    const { l, dir } = readyLauncher(async () => {
      fs.writeFileSync(path.join(dir, 'shutdown-answer.json'), JSON.stringify({ unsaved: ['C:/a.project'], saved: ['C:/a.project'], saveError: null, kept: false }));
      alive = false;
      throw new Error('CODESYS stopped while the command was running: process exited');
    });
    (l as unknown as { isRunning: () => boolean }).isRunning = () => alive;
    (l as unknown as { sleep: (ms: number) => Promise<void> }).sleep = async () => undefined;
    const o = await l.shutdown('save');
    expect(o.closed).toBe(true);
    expect(o.note).toBe('Saved: C:/a.project.');
  });
});

describe('shutdown while logged in to a PLC (0.23.1, F4)', () => {
  const answer = (o: object) => async () => ({ success: true, output: `UNSAVED_JSON: ${JSON.stringify(o)}\nSCRIPT_SUCCESS`, error: '', timestamp: 0 });

  it('keep (server stop, /mcp): nothing closed, CODESYS stays, the application is named', async () => {
    const { l, dir } = readyLauncher(answer({ unsaved: [], saved: [], saveError: null, kept: true, loggedIn: ['Application'] }));
    const o = await l.shutdown('keep');
    expect(o.closed).toBe(false);
    expect(o.loggedIn).toEqual(['Application']);
    expect(o.note).toBe('Logged in to a PLC (Application); nothing was closed, CODESYS stays open.');
    expect(fs.existsSync(path.join(dir, STOPPING_SIGNAL))).toBe(false);
    expect((l as unknown as { state: string }).state).toBe('ready');
  });

  it('save: the note also names what was saved', async () => {
    const { l } = readyLauncher(answer({ unsaved: ['C:/a.project'], saved: ['C:/a.project'], saveError: null, kept: true, loggedIn: ['Application'] }));
    const o = await l.shutdown('save');
    expect(o.note).toBe('Logged in to a PLC (Application); nothing was closed, CODESYS stays open. Saved: C:/a.project.');
  });

  it('the shutdown_codesys reply asks for disconnect_from_device, not for save / discard', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'server.ts'), 'utf8');
    const at = src.indexOf('outcome.loggedIn.length');
    expect(at).toBeGreaterThan(0);
    const reply = src.slice(at, src.indexOf('};', at));
    expect(reply).toMatch(/Call disconnect_from_device first/);
    expect(reply).not.toMatch(/discard/);
  });
});

describe('a requested quit is not a crash (F3)', () => {
  const status = (l: CodesysLauncher) => l.getStatus() as unknown as { state: string; lastError: string | null };
  const gone = (l: CodesysLauncher) => (l as unknown as { processGone(pid: number, id: string): void }).processGone(4242, 'gone');

  it('the health check sees CODESYS quit during shutdown_codesys: stopped, no error', async () => {
    let alive = true;
    const { l } = readyLauncher(async () => {
      alive = false;
      gone(l); // the 2 s health check fires while the quit script runs
      throw new Error('no result: CODESYS quit');
    });
    (l as unknown as Record<string, unknown>).isRunning = () => alive;
    const o = await l.shutdown('refuse');
    expect(o.closed).toBe(true);
    expect(status(l)).toMatchObject({ state: 'stopped', lastError: null });
  });

  it('without a shutdown the same finding is a crash', () => {
    const { l } = readyLauncher(async () => undefined);
    gone(l);
    expect(status(l)).toMatchObject({ state: 'error', lastError: 'CODESYS process died unexpectedly' });
  });

  it('a save that outlived its limit quits by itself later: stopped, no error', async () => {
    const { l } = readyLauncher(async () => { throw new StillRunningError(running); });
    const o = await l.shutdown('save');
    expect(o.closed).toBe(false);
    gone(l);
    expect(status(l)).toMatchObject({ state: 'stopped', lastError: null });
  });

  it('CODESYS kept open (unsaved changes): a later death is a crash again', async () => {
    const { l } = readyLauncher(async () => ({ success: true, output: 'UNSAVED_JSON: {"unsaved":["A.project"],"saved":[],"kept":true,"loggedIn":[]}' }));
    const o = await l.shutdown('refuse');
    expect(o.closed).toBe(false);
    gone(l);
    expect(status(l)).toMatchObject({ state: 'error', lastError: 'CODESYS process died unexpectedly' });
  });
});
