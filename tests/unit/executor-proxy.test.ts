import { describe, it, expect, vi } from 'vitest';
import { ExecutorProxy, UnavailableExecutor, rearmLazyOnError } from '../../src/executor-proxy';
import { IpcResult, ScriptExecutor } from '../../src/types';

function fake(tag: string): ScriptExecutor & { calls: number } {
  const ex = {
    calls: 0,
    async executeScript(): Promise<IpcResult> {
      ex.calls++;
      return { success: true, output: tag } as IpcResult;
    },
  };
  return ex;
}

describe('ExecutorProxy lazy starter', () => {
  it('runs the starter once on the first call and waits for its swap', async () => {
    const headless = fake('headless');
    const persistent = fake('persistent');
    const proxy = new ExecutorProxy(headless);
    let resolveLaunch!: () => void;
    const starter = vi.fn(() => {
      proxy.swap(persistent, new Promise<void>((r) => { resolveLaunch = r; }));
    });
    proxy.setLazyStarter(starter);
    expect(proxy.isLazyPending()).toBe(true);

    const p1 = proxy.executeScript('a');
    const p2 = proxy.executeScript('b');
    expect(starter).toHaveBeenCalledTimes(1);
    expect(proxy.isLazyPending()).toBe(false);
    resolveLaunch();
    expect((await p1).output).toBe('persistent');
    expect((await p2).output).toBe('persistent');
    expect(headless.calls).toBe(0);
  });

  it('falls back to the old executor if the lazy launch fails', async () => {
    const headless = fake('headless');
    const proxy = new ExecutorProxy(headless);
    proxy.setLazyStarter(() => proxy.swap(fake('persistent'), Promise.reject(new Error('x'))));
    await expect(proxy.executeScript('a')).rejects.toThrow('x');
    expect((await proxy.executeScript('b')).output).toBe('headless');
  });

  it('swapNow disarms a pending starter', async () => {
    const proxy = new ExecutorProxy(fake('headless'));
    const starter = vi.fn();
    proxy.setLazyStarter(starter);
    proxy.swapNow(fake('persistent'));
    expect(proxy.isLazyPending()).toBe(false);
    expect((await proxy.executeScript('a')).output).toBe('persistent');
    expect(starter).not.toHaveBeenCalled();
  });
});

describe('UnavailableExecutor (headless fallback disabled)', () => {
  it('fails every call with the given reason', async () => {
    const r = await new UnavailableExecutor('not running').executeScript('x');
    expect(r.success).toBe(false);
    expect(r.error).toBe('not running');
    expect(r.output).toBe('');
  });

  it('keeps failing after a rejected launch, until swapNow installs a live executor', async () => {
    const proxy = new ExecutorProxy(new UnavailableExecutor('not running'));
    const failed = Promise.reject(new Error('launch failed'));
    failed.catch(() => undefined);
    proxy.swap(fake('persistent'), failed);
    await expect(proxy.executeScript('a')).rejects.toThrow('launch failed');
    const after = await proxy.executeScript('b');
    expect(after.success).toBe(false);
    expect(after.error).toBe('not running');
    proxy.swapNow(fake('persistent'));
    expect((await proxy.executeScript('c')).output).toBe('persistent');
  });
});

describe('rearmLazyOnError (CODESYS ended while active, lazy mode)', () => {
  function launcherFake() {
    const cbs: Array<(s: string) => void> = [];
    const l = Object.assign(fake('persistent'), {
      onStateChange: (cb: (s: string) => void) => { cbs.push(cb); },
      emit: (s: string) => cbs.forEach((cb) => cb(s)),
    });
    return l;
  }

  it('the next call starts CODESYS again instead of failing on the dead launcher', async () => {
    const dead = launcherFake();
    const proxy = new ExecutorProxy(fake('startup'));
    proxy.swapNow(dead);
    const fresh = fake('fresh');
    const starter = vi.fn(() => proxy.swap(fresh, Promise.resolve()));
    const onRearm = vi.fn();
    rearmLazyOnError(dead, proxy, () => fake('fallback'), starter, onRearm);

    dead.emit('error');
    expect(onRearm).toHaveBeenCalledTimes(1);
    expect(proxy.isLazyPending()).toBe(true);
    expect((await proxy.executeScript('a')).output).toBe('fresh');
    expect(starter).toHaveBeenCalledTimes(1);
  });

  it('ignores other states and a launcher that is not the active executor (failed launch)', () => {
    const l = launcherFake();
    const proxy = new ExecutorProxy(fake('startup'));
    const starter = vi.fn();
    rearmLazyOnError(l, proxy, () => fake('fallback'), starter);
    l.emit('error');                  // not active: a launch that failed
    expect(proxy.isLazyPending()).toBe(false);
    proxy.swapNow(l);
    l.emit('ready');
    l.emit('stopping');
    expect(proxy.isLazyPending()).toBe(false);
  });
});
