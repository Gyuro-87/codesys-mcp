/**
 * ExecutorProxy - stable reference that forwards executeScript calls to a
 * swappable inner executor, gated on a readiness promise.
 *
 * Solves the launcher-swap race: when persistent-mode auto-launch resolves
 * mid-call and the tool handler had already captured a `let executor`
 * binding, the rest of the in-flight call would either still use the old
 * executor (closure-binding semantics in JS reads lazily, but the result is
 * the same: no atomic swap point), or two parallel calls that arrive within
 * the swap window would land on different executors and race on the same
 * project file.
 *
 * The proxy reference is stable (`const`), and every executeScript awaits
 * the readyPromise first. swap() updates the readyPromise; new calls block
 * on the new promise until it resolves, then run on the new inner executor.
 * Calls that started before swap() finish on whichever inner they snapshotted.
 */
import { IpcResult, ScriptExecutor } from './types';

/**
 * Executor used when headless fallback is disabled and no persistent CODESYS
 * instance is available. Every call fails fast with an actionable message
 * instead of silently spawning --noUI processes.
 */
export class UnavailableExecutor implements ScriptExecutor {
  constructor(private readonly reason: string) {}

  async executeScript(): Promise<IpcResult> {
    return {
      requestId: 'unavailable',
      success: false,
      output: '',
      error: this.reason,
      timestamp: Date.now(),
    };
  }
}

export class ExecutorProxy implements ScriptExecutor {
  private inner: ScriptExecutor;
  private readyPromise: Promise<void> = Promise.resolve();
  // Monotonic version stamp - each swap call increments it, and pending
  // chains compare against the live version before applying their inner.
  // Stops a slow-resolving background swap from later overwriting a faster
  // explicit swapNow (e.g. user calls launch_codesys while the auto-launch
  // is still resolving).
  private swapVersion: number = 0;

  constructor(initial: ScriptExecutor) {
    this.inner = initial;
  }

  /** Replace the inner executor once `newReady` resolves.
   *
   * Calls to executeScript that arrive AFTER this returns will block on
   * newReady before delegating to the new inner. If newReady rejects, the
   * old inner stays in place and subsequent calls run on it.
   */
  swap(newInner: ScriptExecutor, newReady: Promise<void>): void {
    const myVersion = ++this.swapVersion;
    // Chain the new readiness onto whatever was previously pending so callers
    // never see the inner change without a corresponding readyPromise resolve.
    const chained = this.readyPromise.then(() => newReady);
    this.readyPromise = chained;
    chained
      .then(() => {
        if (myVersion === this.swapVersion) {
          this.inner = newInner;
        }
        // else: a later swap superseded us; do nothing.
      })
      .catch(() => {
        if (myVersion === this.swapVersion) {
          // Keep the old inner. Reset readyPromise so future calls don't block.
          this.readyPromise = Promise.resolve();
        }
      });
  }

  /** Synchronously swap the inner executor with no readiness gate. Use only
   *  for explicit tool-driven transitions (launch_codesys, shutdown_codesys)
   *  where the caller has already awaited the underlying readiness.
   *  Bumps swapVersion so any pending background swap won't overwrite us. */
  swapNow(newInner: ScriptExecutor): void {
    this.swapVersion++;
    this.inner = newInner;
    this.readyPromise = Promise.resolve();
    this.lazyStarter = null;
  }

  // Lazy launch: called once, synchronously, by the first executeScript.
  // It is expected to call swap() so that call waits for the new executor.
  private lazyStarter: (() => void) | null = null;

  /** Arm (or with null: disarm) a one-shot starter that runs on the next
   *  executeScript before it waits for readiness. swapNow() disarms it. */
  setLazyStarter(starter: (() => void) | null): void {
    this.lazyStarter = starter;
  }

  /** True while a lazy starter is armed and has not fired yet. */
  isLazyPending(): boolean {
    return this.lazyStarter !== null;
  }

  /** Snapshot the current inner reference - useful for status reporting. */
  current(): ScriptExecutor {
    return this.inner;
  }

  async executeScript(content: string, timeoutMs?: number): Promise<IpcResult> {
    const starter = this.lazyStarter;
    if (starter) {
      this.lazyStarter = null; // one shot, even if the starter throws
      starter();
    }
    await this.readyPromise;
    return this.inner.executeScript(content, timeoutMs);
  }
}

/**
 * Lazy mode: when the active persistent executor ends ('error': CODESYS
 * closed by hand, quit by the previous server's stop script after /mcp,
 * crashed), route calls to `fallback()` and arm `starter` again, so the next
 * call starts CODESYS instead of failing until launch_codesys. A failed launch
 * is not affected: during a launch the active executor is still the previous one.
 */
export function rearmLazyOnError(
  launcher: ScriptExecutor & { onStateChange(cb: (state: string) => void): void },
  proxy: ExecutorProxy,
  fallback: () => ScriptExecutor,
  starter: () => void,
  onRearm?: () => void,
): void {
  launcher.onStateChange((state) => {
    if (state !== 'error' || proxy.current() !== launcher) return;
    proxy.swapNow(fallback());
    proxy.setLazyStarter(starter);
    onRearm?.();
  });
}
