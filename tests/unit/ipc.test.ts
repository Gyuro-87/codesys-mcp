import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn, ChildProcess } from 'child_process';
// runInTool through ipc: the stress run R6 once saw a second instance of call-context under vitest
import { IpcClient, DEFAULT_IPC_CONFIG, StillRunningError, BusyError, runInTool } from '../../src/ipc';

const TEST_BASE = path.join(os.tmpdir(), 'codesys-mcp-test-ipc');

function createTestIpcDir(): string {
  const dir = path.join(TEST_BASE, `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function spawnMockWatcher(ipcDir: string): ChildProcess {
  const mockWatcherPath = path.join(__dirname, '..', 'mock_watcher.py');
  const child = spawn('python', [mockWatcherPath, '--ipc-dir', ipcDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return child;
}

async function waitForReady(ipcDir: string, timeoutMs = 30_000): Promise<void> {
  const readyPath = path.join(ipcDir, 'ready.signal');
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(readyPath)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Watcher did not become ready');
}

describe('IpcClient', () => {
  let ipcDir: string;
  let client: IpcClient;

  beforeEach(() => {
    ipcDir = createTestIpcDir();
    client = new IpcClient({
      baseDir: ipcDir,
      ...DEFAULT_IPC_CONFIG,
      commandTimeoutMs: 10_000,
    });
  });

  afterEach(async () => {
    try {
      fs.rmSync(ipcDir, { recursive: true, force: true });
    } catch { /* ignore */ }
  });

  it('ensureDirectories creates commands/ and results/ dirs', async () => {
    await client.ensureDirectories();
    expect(fs.existsSync(path.join(ipcDir, 'commands'))).toBe(true);
    expect(fs.existsSync(path.join(ipcDir, 'results'))).toBe(true);
  });

  it('isReady returns false before watcher, true after', async () => {
    expect(await client.isReady()).toBe(false);
    // Write ready signal manually
    fs.mkdirSync(ipcDir, { recursive: true });
    fs.writeFileSync(path.join(ipcDir, 'ready.signal'), '{}');
    expect(await client.isReady()).toBe(true);
  });

  it('sendTerminate writes terminate.signal', async () => {
    fs.mkdirSync(ipcDir, { recursive: true });
    await client.sendTerminate();
    expect(fs.existsSync(path.join(ipcDir, 'terminate.signal'))).toBe(true);
  });

  it('cleanup removes session directory', async () => {
    await client.ensureDirectories();
    expect(fs.existsSync(ipcDir)).toBe(true);
    await client.cleanup();
    expect(fs.existsSync(ipcDir)).toBe(false);
  });

  describe('with mock watcher', () => {
    let watcher: ChildProcess;

    beforeEach(async () => {
      await client.ensureDirectories();
      watcher = spawnMockWatcher(ipcDir);
      await waitForReady(ipcDir);
    }, 40_000);

    afterEach(async () => {
      // Send terminate signal and wait for watcher to exit
      try {
        await client.sendTerminate();
        await new Promise((r) => setTimeout(r, 500));
      } catch { /* ignore */ }
      try {
        watcher.kill();
      } catch { /* ignore */ }
    });

    it('sendCommand roundtrip - print Hello World', async () => {
      const result = await client.sendCommand('print("Hello World")');
      // The whole result on failure: success alone hides the watcher's error text.
      expect(result, `error: ${result.error}`).toMatchObject({ success: true });
      expect(result.output).toContain('Hello World');
    });

    it('sendCommand handles script error', async () => {
      const result = await client.sendCommand('raise Exception("test error")');
      expect(result.success, `error: ${result.error} output: ${result.output}`).toBe(false);
      expect(result.error).toContain('test error');
    });

    it('sendCommand handles SystemExit(0) as success', async () => {
      const result = await client.sendCommand('import sys; sys.exit(0)');
      expect(result.success, `error: ${result.error} output: ${result.output}`).toBe(true);
    });

    it('sendCommand handles SystemExit(1) as failure', async () => {
      const result = await client.sendCommand('import sys; sys.exit(1)');
      expect(result.success, `error: ${result.error} output: ${result.output}`).toBe(false);
    });

    it('namespace isolation between commands', async () => {
      const result1 = await client.sendCommand('x = 42\nprint("set x")');
      expect(result1.success).toBe(true);
      expect(result1.output).toContain('set x');

      const result2 = await client.sendCommand('print(x)');
      expect(result2.success).toBe(false); // x not defined in fresh namespace
    });

    it('large output - 100KB of text', async () => {
      const script = 'print("A" * 102400)';
      const result = await client.sendCommand(script);
      expect(result.success, `error: ${result.error} output: ${result.output}`).toBe(true);
      expect(result.output.length).toBeGreaterThanOrEqual(102400);
    });

    it('serialization - concurrent commands execute sequentially', async () => {
      // Send two commands concurrently
      const p1 = client.sendCommand('import time; time.sleep(0.1); print("first")');
      const p2 = client.sendCommand('print("second")');

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.success).toBe(true);
      expect(r2.success).toBe(true);
      expect(r1.output).toContain('first');
      expect(r2.output).toContain('second');
      // r1 should complete before r2 starts (due to mutex)
      expect(r1.timestamp).toBeLessThanOrEqual(r2.timestamp);
    });

    it('SCRIPT_SUCCESS marker in output', async () => {
      const result = await client.sendCommand('print("SCRIPT_SUCCESS: done")');
      expect(result.success, `error: ${result.error} output: ${result.output}`).toBe(true);
      expect(result.output).toContain('SCRIPT_SUCCESS');
    });

    it('SCRIPT_ERROR marker in output', async () => {
      const result = await client.sendCommand('print("SCRIPT_ERROR: something went wrong")');
      expect(result.success, `error: ${result.error} output: ${result.output}`).toBe(false);
    });
  });

  describe('commands that outlive their limit (0.23.0)', () => {
    let watcher: ChildProcess;

    beforeEach(async () => {
      await client.ensureDirectories();
      watcher = spawnMockWatcher(ipcDir);
      await waitForReady(ipcDir);
    }, 40_000);

    afterEach(async () => {
      try { await client.sendTerminate(); } catch { /* ignore */ }
      watcher.kill();
      await new Promise((r) => setTimeout(r, 200));
    });

    it('reports still running, refuses new calls at once, then shows the late result once', async () => {
      const err = await client.sendCommand('import time\ntime.sleep(2.5)\nprint("SCRIPT_SUCCESS late")', 800).catch((e) => e);
      expect(err).toBeInstanceOf(StillRunningError);
      expect(String(err.message)).toMatch(/Still running in CODESYS after 1 s: server .*not cancelled/);
      const t0 = Date.now();
      await expect(client.sendCommand('print("SCRIPT_SUCCESS")')).rejects.toBeInstanceOf(BusyError);
      expect(Date.now() - t0).toBeLessThan(500);
      expect(client.getRunning()?.requestId).toBe(err.running.requestId);

      const seen: string[] = [];
      client.onLateResult(err.running.requestId, (r) => seen.push(r.output));
      const start = Date.now();
      while (client.getRunning() && Date.now() - start < 30_000) await new Promise((r) => setTimeout(r, 100));
      expect(client.getRunning()).toBeNull();
      expect(seen.join('')).toMatch(/SCRIPT_SUCCESS late/);
      const late = client.takeLateResults();
      expect(late).toHaveLength(1);
      expect(late[0].success).toBe(true);
      expect(late[0].finishedAt - late[0].startedAt).toBeGreaterThanOrEqual(2_000);
      expect(client.takeLateResults()).toHaveLength(0); // shown once
      // result file and marker are gone; the channel works again
      expect(fs.readdirSync(path.join(ipcDir, 'results'))).toEqual([]);
      const ok = await client.sendCommand('print("SCRIPT_SUCCESS again")');
      expect(ok.output).toMatch(/again/);
    }, 60_000);
  });

  it('a command the watcher never started is withdrawn after the timeout', async () => {
    await client.ensureDirectories();
    const c = new IpcClient({ baseDir: ipcDir, ...DEFAULT_IPC_CONFIG, commandTimeoutMs: 400 });
    await expect(c.sendCommand('print("x")')).rejects.toThrow(/did not start it.*Nothing was run/);
    expect(fs.readdirSync(path.join(ipcDir, 'commands'))).toEqual([]);
    expect(c.getRunning()).toBeNull();
  });

  it('cleanStaleFiles deletes leftovers and adopts a command an earlier server left running', async () => {
    await client.ensureDirectories();
    const res = path.join(ipcDir, 'results');
    const cmd = path.join(ipcDir, 'commands');
    fs.writeFileSync(path.join(res, 'x.result.json.tmp'), '');
    fs.writeFileSync(path.join(res, 'run1.started'), '1');
    fs.writeFileSync(path.join(cmd, 'run1.command.json'), '{}');
    fs.writeFileSync(path.join(cmd, 'run1.py'), '');
    fs.writeFileSync(path.join(cmd, 'queued.command.json'), '{}');
    fs.writeFileSync(path.join(cmd, 'queued.py'), '');
    const adopted = await client.cleanStaleFiles();
    expect(adopted?.requestId).toBe('run1');
    expect(fs.readdirSync(res).sort()).toEqual(['run1.started']);
    expect(fs.readdirSync(cmd).sort()).toEqual(['run1.command.json', 'run1.py']);
    await expect(client.sendCommand('print(1)')).rejects.toThrow(/still running a call of an earlier server session/);
    // its result arrives: picked up, the channel is free again
    fs.writeFileSync(path.join(res, 'run1.result.json'), JSON.stringify({ requestId: 'run1', success: true, output: 'SCRIPT_SUCCESS', error: '', timestamp: Date.now() / 1000 }));
    expect(client.getRunning()).toBeNull();
    expect(client.takeLateResults()[0]).toMatchObject({ requestId: 'run1', success: true });
  });

  it('after a server restart: the running command keeps its tool name, refuses calls, and its result is not lost', async () => {
    await client.ensureDirectories();
    const res = path.join(ipcDir, 'results');
    const t0 = Date.now() / 1000 - 30;
    // watcher 0.5.0 marker of a command the earlier server sent
    fs.writeFileSync(path.join(res, 'long.started'), JSON.stringify({ tool: 'eval_python', startedAt: t0 }));
    const adopted = await client.cleanStaleFiles();
    expect(adopted).toMatchObject({ requestId: 'long', tool: 'eval_python' });
    expect(Math.abs(adopted!.startedAt - t0 * 1000)).toBeLessThan(5);
    expect(fs.existsSync(path.join(res, 'long.started'))).toBe(true);
    await expect(client.sendCommand('print(1)')).rejects.toThrow(/Refused: CODESYS is still running eval_python/);
    fs.writeFileSync(path.join(res, 'long.result.json'), JSON.stringify({
      requestId: 'long', success: true, output: 'SCRIPT_SUCCESS', error: '', timestamp: t0 + 150, tool: 'eval_python', startedAt: t0,
    }));
    fs.unlinkSync(path.join(res, 'long.started'));
    expect(client.getRunning()).toBeNull();
    const late = client.takeLateResults();
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ requestId: 'long', tool: 'eval_python', success: true });
    expect(Math.round((late[0].finishedAt - late[0].startedAt) / 1000)).toBe(150);
    expect(client.takeLateResults()).toHaveLength(0);
  });

  it('a result that came while no server ran is reported once as a late result, not deleted unseen', async () => {
    await client.ensureDirectories();
    const res = path.join(ipcDir, 'results');
    const t0 = Date.now() / 1000 - 200;
    fs.writeFileSync(path.join(res, 'gone.result.json'), JSON.stringify({
      requestId: 'gone', success: false, output: 'SCRIPT_ERROR: boom', error: 'x', timestamp: t0 + 150, tool: 'compile_project', startedAt: t0,
    }));
    fs.writeFileSync(path.join(res, 'legacy.result.json'), JSON.stringify({ requestId: 'legacy', success: true, output: 'SCRIPT_SUCCESS', error: '', timestamp: t0 }));
    fs.writeFileSync(path.join(res, 'broken.result.json'), '{');
    expect(await client.cleanStaleFiles()).toBeNull();
    expect(fs.readdirSync(res)).toEqual([]);
    const late = client.takeLateResults().sort((a, b) => a.requestId.localeCompare(b.requestId));
    expect(late.map((l) => [l.requestId, l.tool, l.success])).toEqual([
      ['gone', 'compile_project', false],
      ['legacy', 'a call of an earlier server session', true],
    ]);
    expect(client.takeLateResults()).toHaveLength(0);
    // nothing runs: calls are not refused
    expect(client.getRunning()).toBeNull();
  });

  it('the command names the calling tool; the watcher returns it with the result', async () => {
    await client.ensureDirectories();
    const watcher = spawnMockWatcher(ipcDir);
    try {
      await waitForReady(ipcDir);
      const tagged = await runInTool('compile_project', () => client.sendCommand('print("SCRIPT_SUCCESS")'));
      expect(tagged.tool, `error: ${tagged.error}`).toBe('compile_project');
      expect(typeof tagged.startedAt).toBe('number');
      const plain = await client.sendCommand('print("SCRIPT_SUCCESS")');
      expect(plain.tool).toBe('server');
    } finally {
      try { await client.sendTerminate(); } catch { /* ignore */ }
      watcher.kill();
    }
  }, 60_000);

  it('sendCommand timeout - no watcher', async () => {
    await client.ensureDirectories();
    const shortTimeoutClient = new IpcClient({
      baseDir: ipcDir,
      ...DEFAULT_IPC_CONFIG,
      commandTimeoutMs: 500,
    });

    await expect(
      shortTimeoutClient.sendCommand('print("hello")')
    ).rejects.toThrow(/timed out/);
  });
});
