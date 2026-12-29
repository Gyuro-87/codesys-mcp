/**
 * File-based IPC transport layer.
 * Writes command files, polls for result files, with command serialization.
 */

import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { IpcConfig, IpcResult, IpcCommand, RequestId } from './types';
import { ipcLog } from './logger';
import { currentTool } from './call-context';
import { dialogHint } from './device-credentials';

/** Default IPC configuration */
export const DEFAULT_IPC_CONFIG: Omit<IpcConfig, 'baseDir'> = {
  commandTimeoutMs: 60_000,
  pollIntervalMs: 100,
  maxPollIntervalMs: 1_000,
  deleteResultAfterRead: true,
};

/**
 * Async mutex for serializing commands.
 * Ensures only one command is in-flight at a time.
 */
class AsyncMutex {
  private _queue: Array<() => void> = [];
  private _locked = false;

  async acquire(): Promise<void> {
    if (!this._locked) {
      this._locked = true;
      return;
    }
    return new Promise<void>((resolve) => {
      this._queue.push(resolve);
    });
  }

  release(): void {
    if (this._queue.length > 0) {
      const next = this._queue.shift()!;
      next();
    } else {
      this._locked = false;
    }
  }
}

/**
 * Atomic file write: write to .tmp then rename.
 * Uses fsync to ensure data is flushed to disk before rename.
 */
async function atomicWrite(filePath: string, content: string): Promise<void> {
  const tmpPath = filePath + '.tmp';
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeSync(fd, content, undefined, 'utf-8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

/** Wait this long before the first dialog probe, then probe every DIALOG_PROBE_EVERY_MS. */
export const DIALOG_PROBE_AFTER_MS = 10_000;
export const DIALOG_PROBE_EVERY_MS = 5_000;

export const DIALOG_PENDING_NOTE =
  ' The command is still pending in CODESYS and runs to completion once the dialog is answered in the IDE (no automatic answer).';

/** Start of the error thrown when CODESYS ends while a command waits for its result. */
export const CODESYS_GONE_PREFIX = 'CODESYS stopped while the command was running: ';

/** A command whose time limit ran out while CODESYS still runs it (0.23.0, spec 2.2). */
export interface RunningCommand {
  requestId: string;
  /** Tool that sent it ('server' for internal calls, or a call of an earlier server session). */
  tool: string;
  startedAt: number;
  /** The limit that ran out (0 when unknown: adopted from an earlier server). */
  timeoutMs: number;
}

/** How a command that outlived its limit ended; get_codesys_status shows each once. */
export interface LateResult {
  requestId: string;
  tool: string;
  startedAt: number;
  finishedAt: number;
  /** null: CODESYS ended before the result came, outcome unknown. */
  success: boolean | null;
  result: IpcResult | null;
  note?: string;
}

/** Thrown when the time limit ran out while CODESYS still runs the command. */
export class StillRunningError extends Error {
  constructor(public readonly running: RunningCommand, detail?: string) {
    super(
      `Still running in CODESYS after ${Math.round(running.timeoutMs / 1000)} s: ${running.tool} ` +
      `(started ${clock(running.startedAt)}). Its outcome is unknown, it was not cancelled.` +
      (detail ? ` ${detail}` : '') +
      ' New calls are refused until it ends; get_codesys_status shows when it ends and how.'
    );
    this.name = 'StillRunningError';
  }
}

/** A modal dialog blocks the command; it runs on once the dialog is answered. Same handling as StillRunningError. */
export class DialogPendingError extends StillRunningError {
  constructor(running: RunningCommand, dialog: string) {
    super(running);
    this.message = dialog + dialogHint(dialog) + DIALOG_PENDING_NOTE;
    this.name = 'DialogPendingError';
  }
}

/** Thrown at once for a new call while an earlier command still runs in CODESYS. */
export class BusyError extends Error {
  constructor(public readonly running: RunningCommand) {
    super(
      `Refused: CODESYS is still running ${running.tool} (started ${clock(running.startedAt)}, ` +
      `${Math.round((Date.now() - running.startedAt) / 1000)} s ago). Nothing was run. ` +
      'Wait until it ends (get_codesys_status shows it), or answer the dialog in the IDE if one is open.'
    );
    this.name = 'BusyError';
  }
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-GB', { hour12: false });
}

/** Marker the watcher writes into results/ when it starts a command (0.23.0). */
/** Re-exported so tests tag calls through the same module instance the IPC layer reads. */
export { runInTool } from './call-context';

export const STARTED_SUFFIX = '.started';
const EARLIER_SESSION_TOOL = 'a call of an earlier server session';

/** Start marker: JSON {tool, startedAt (s)} from watcher 0.5.0, a bare float (s) from 0.4.0. */
function readStartMarker(p: string): { tool?: string; startedAt: number } {
  let text = '';
  let mtime = Date.now();
  try {
    text = fs.readFileSync(p, 'utf-8');
    mtime = fs.statSync(p).mtimeMs;
  } catch { /* gone: defaults */ }
  try {
    const j = JSON.parse(text);
    if (j && typeof j === 'object') {
      return {
        tool: typeof j.tool === 'string' && j.tool ? j.tool : undefined,
        startedAt: typeof j.startedAt === 'number' ? Math.round(j.startedAt * 1000) : mtime,
      };
    }
    if (typeof j === 'number') return { startedAt: Math.round(j * 1000) };
  } catch { /* not JSON */ }
  return { startedAt: mtime };
}
const LATE_POLL_MS = 1_000;

export class IpcClient {
  private config: IpcConfig;
  /** Returns a 'CODESYS dialog is open: ...' message, or null. Set by the launcher. */
  private dialogProbe: (() => Promise<string | null>) | null = null;
  private dialogProbeAfterMs = DIALOG_PROBE_AFTER_MS;
  private dialogProbeEveryMs = DIALOG_PROBE_EVERY_MS;
  /** Returns why CODESYS is gone (process exited / died), or null while it runs. Set by the launcher. */
  private deathProbe: (() => string | null) | null = null;
  private mutex = new AsyncMutex();
  private commandsDir: string;
  private resultsDir: string;
  /** Command still running in CODESYS after its limit ran out; new calls are refused meanwhile. */
  private running: RunningCommand | null = null;
  private late: LateResult[] = [];
  private lateListeners = new Map<string, (r: IpcResult) => void>();
  private lateTimer: ReturnType<typeof setInterval> | null = null;

  setDialogProbe(
    probe: (() => Promise<string | null>) | null,
    afterMs: number = DIALOG_PROBE_AFTER_MS,
    everyMs: number = DIALOG_PROBE_EVERY_MS
  ): void {
    this.dialogProbe = probe;
    this.dialogProbeAfterMs = afterMs;
    this.dialogProbeEveryMs = everyMs;
  }

  setDeathProbe(probe: (() => string | null) | null): void {
    this.deathProbe = probe;
  }

  constructor(config: IpcConfig) {
    this.config = config;
    this.commandsDir = path.join(config.baseDir, 'commands');
    this.resultsDir = path.join(config.baseDir, 'results');
  }

  /** Create commands/ and results/ directories */
  async ensureDirectories(): Promise<void> {
    fs.mkdirSync(this.commandsDir, { recursive: true });
    fs.mkdirSync(this.resultsDir, { recursive: true });
    ipcLog.debug(`IPC directories created at ${this.config.baseDir}`);
  }

  /** Check if the watcher has written ready.signal */
  async isReady(): Promise<boolean> {
    const signalPath = path.join(this.config.baseDir, 'ready.signal');
    return fs.existsSync(signalPath);
  }

  /** Write terminate.signal to request watcher shutdown */
  async sendTerminate(): Promise<void> {
    const signalPath = path.join(this.config.baseDir, 'terminate.signal');
    await atomicWrite(signalPath, JSON.stringify({ timestamp: Date.now() }));
    ipcLog.info('Terminate signal sent');
  }

  /**
   * Send a command to the watcher and wait for result.
   * Serialized via async mutex — only one command in-flight at a time.
   * Refused at once (BusyError) while an earlier command still runs in CODESYS.
   */
  async sendCommand(scriptContent: string, timeoutMs?: number): Promise<IpcResult> {
    // Read the tool name before the first await: the R6 stress run saw the
    // async context come back empty after an await (1 in 200 runs under load).
    const tool = currentTool();
    this.refuseIfBusy();
    await this.mutex.acquire();
    try {
      this.refuseIfBusy();
      return await this._sendCommandInternal(scriptContent, timeoutMs, tool);
    } finally {
      this.mutex.release();
    }
  }

  private refuseIfBusy(): void {
    this.collectLate();
    if (this.running) throw new BusyError(this.running);
  }

  /** The command still running in CODESYS after its limit, or null. */
  getRunning(): RunningCommand | null {
    this.collectLate();
    return this.running;
  }

  /** Late results not shown yet; each is returned once. */
  takeLateResults(): LateResult[] {
    this.collectLate();
    const l = this.late;
    this.late = [];
    return l;
  }

  /** Called with the result when the command `requestId` ends after its limit (not when CODESYS dies). */
  onLateResult(requestId: string, listener: (r: IpcResult) => void): void {
    this.lateListeners.set(requestId, listener);
  }

  /** Pick up the result of a command that outlived its limit: read, log, delete. */
  collectLate(): void {
    const r = this.running;
    if (!r) return;
    const resultPath = path.join(this.resultsDir, `${r.requestId}.result.json`);
    if (fs.existsSync(resultPath)) {
      let result: IpcResult;
      try {
        result = JSON.parse(fs.readFileSync(resultPath, 'utf-8'));
      } catch {
        return; // not complete yet: next time
      }
      this.removeQuietly(resultPath);
      this.removeQuietly(path.join(this.resultsDir, r.requestId + STARTED_SUFFIX));
      this.running = null;
      this.stopLateTimer();
      const success = !!result.success && (result.output ?? '').includes('SCRIPT_SUCCESS');
      const finishedAt = typeof result.timestamp === 'number' ? Math.round(result.timestamp * 1000) : Date.now();
      this.late.push({ requestId: r.requestId, tool: r.tool, startedAt: r.startedAt, finishedAt, success, result });
      ipcLog.info(`Late result of ${r.tool} (${r.requestId}): success=${success} after ${Math.round((finishedAt - r.startedAt) / 1000)} s`);
      const listener = this.lateListeners.get(r.requestId);
      this.lateListeners.delete(r.requestId);
      if (listener) {
        try { listener(result); } catch (err) { ipcLog.warn(`Late result listener failed: ${err}`); }
      }
      return;
    }
    const death = this.deathProbe?.();
    if (death) {
      this.running = null;
      this.stopLateTimer();
      this.lateListeners.delete(r.requestId);
      this.late.push({
        requestId: r.requestId, tool: r.tool, startedAt: r.startedAt, finishedAt: Date.now(), success: null, result: null,
        note: `CODESYS ended before the result came (${death}); the outcome is unknown`,
      });
    }
  }

  /**
   * Session start (adoption). A command an earlier server left running (marker
   * without result) becomes the running command, so new calls are refused until
   * it ends and its result is collected as a late result. A result nobody
   * collected (the earlier server stopped before it came) is kept as a late
   * result too: get_codesys_status shows it once. Commands that never started
   * are deleted: nobody waits for them any more.
   */
  async cleanStaleFiles(): Promise<RunningCommand | null> {
    let entries: string[] = [];
    try { entries = fs.readdirSync(this.resultsDir); } catch { return null; }
    const results = new Set(entries.filter((f) => f.endsWith('.result.json')).map((f) => f.slice(0, -'.result.json'.length)));
    let adopted: RunningCommand | null = null;
    for (const f of entries) {
      const full = path.join(this.resultsDir, f);
      if (f.endsWith(STARTED_SUFFIX)) {
        const id = f.slice(0, -STARTED_SUFFIX.length);
        if (!results.has(id) && !adopted) {
          const m = readStartMarker(full);
          adopted = { requestId: id, tool: m.tool ?? EARLIER_SESSION_TOOL, startedAt: m.startedAt, timeoutMs: 0 };
          continue;
        }
      } else if (f.endsWith('.result.json')) {
        const id = f.slice(0, -'.result.json'.length);
        const late = this.orphanResult(full, path.join(this.resultsDir, id + STARTED_SUFFIX));
        if (late) {
          this.late.push(late);
          ipcLog.info(`Session start: late result of ${late.tool} (${id}) from an earlier server: success=${late.success}`);
        }
      }
      this.removeQuietly(full);
    }
    try {
      for (const f of fs.readdirSync(this.commandsDir)) {
        if (adopted && f.startsWith(adopted.requestId)) continue;
        this.removeQuietly(path.join(this.commandsDir, f));
      }
    } catch { /* no commands dir */ }
    if (adopted) {
      this.running = adopted;
      this.startLateTimer();
      ipcLog.warn(`Session start: ${adopted.requestId} still runs in CODESYS; new calls wait for it`);
    }
    return adopted;
  }

  /** A result file no server collected, as a late result (null if unreadable). */
  private orphanResult(resultPath: string, markerPath: string): LateResult | null {
    let result: IpcResult;
    try {
      result = JSON.parse(fs.readFileSync(resultPath, 'utf-8'));
    } catch {
      return null;
    }
    const marker = fs.existsSync(markerPath) ? readStartMarker(markerPath) : null;
    const finishedAt = typeof result.timestamp === 'number' ? Math.round(result.timestamp * 1000) : Date.now();
    const startedAt = typeof result.startedAt === 'number' ? Math.round(result.startedAt * 1000)
      : marker ? marker.startedAt : finishedAt;
    return {
      requestId: result.requestId ?? path.basename(resultPath, '.result.json'),
      tool: result.tool ?? marker?.tool ?? EARLIER_SESSION_TOOL,
      startedAt,
      finishedAt,
      success: !!result.success && (result.output ?? '').includes('SCRIPT_SUCCESS'),
      result,
    };
  }

  private startLateTimer(): void {
    if (this.lateTimer) return;
    this.lateTimer = setInterval(() => this.collectLate(), LATE_POLL_MS);
    this.lateTimer.unref?.();
  }

  private stopLateTimer(): void {
    if (this.lateTimer) {
      clearInterval(this.lateTimer);
      this.lateTimer = null;
    }
  }

  private removeQuietly(p: string): void {
    try { fs.unlinkSync(p); } catch { /* gone or locked */ }
  }

  /** The command started in CODESYS (watcher marker), or the watcher already took it. */
  private hasStarted(requestId: string): boolean {
    return fs.existsSync(path.join(this.resultsDir, requestId + STARTED_SUFFIX));
  }

  private markRunning(requestId: string, tool: string, startTime: number, timeout: number): RunningCommand {
    this.running = { requestId, tool, startedAt: startTime, timeoutMs: timeout };
    this.startLateTimer();
    return this.running;
  }

  private async _sendCommandInternal(
    scriptContent: string,
    timeoutMs: number | undefined,
    tool: string
  ): Promise<IpcResult> {
    const requestId: RequestId = uuidv4();
    const timeout = timeoutMs ?? this.config.commandTimeoutMs;
    const scriptFileName = `${requestId}.py`;
    const commandFileName = `${requestId}.command.json`;
    const resultFileName = `${requestId}.result.json`;

    const scriptPath = path.join(this.commandsDir, scriptFileName);
    const commandPath = path.join(this.commandsDir, commandFileName);
    const resultPath = path.join(this.resultsDir, resultFileName);

    ipcLog.debug(`Sending command ${requestId}`);

    // Step 1: Write .py script file with fsync. LF only: the watcher reads
    // the file in binary mode (utf-8 decode), and IronPython's exec()
    // rejects '\r' (templates are CRLF on a Windows checkout).
    await atomicWrite(scriptPath, scriptContent.replace(/\r\n?/g, '\n'));

    // Step 2: Write .command.json (triggers watcher)
    const command: IpcCommand = {
      requestId,
      scriptPath: scriptPath,
      timestamp: Date.now(),
      tool,
    };
    await atomicWrite(commandPath, JSON.stringify(command));

    ipcLog.debug(`Command ${requestId} written, polling for result...`);

    // Step 3: Poll for result with progressive backoff
    const startTime = Date.now();
    let pollInterval = this.config.pollIntervalMs;
    let lastProbe = 0;

    while (Date.now() - startTime < timeout) {
      if (fs.existsSync(resultPath)) {
        // Try to read result with retry for partial writes
        const result = await this._readResultWithRetry(resultPath, requestId);
        if (result) {
          // Clean up result file if configured
          if (this.config.deleteResultAfterRead) {
            try {
              fs.unlinkSync(resultPath);
            } catch {
              // Ignore cleanup errors
            }
          }
          this.removeQuietly(path.join(this.resultsDir, requestId + STARTED_SUFFIX));
          ipcLog.debug(
            `Command ${requestId} completed: success=${result.success}`
          );
          return result;
        }
      }

      // CODESYS is gone: no result will come. Fail now instead of waiting
      // for the timeout; the outcome of the script is unknown.
      const death = this.deathProbe?.();
      if (death && !fs.existsSync(resultPath)) {
        this._cleanupCommandFiles(requestId);
        ipcLog.warn(`Command ${requestId}: ${death}`);
        throw new Error(`${CODESYS_GONE_PREFIX}${death}. The command was running; its outcome is unknown.`);
      }

      // A script waiting on a modal CODESYS dialog never returns: report the
      // dialog instead of waiting for the timeout. Read-only, never clicks.
      const elapsed = Date.now() - startTime;
      if (this.dialogProbe && elapsed >= this.dialogProbeAfterMs && Date.now() - lastProbe >= this.dialogProbeEveryMs) {
        lastProbe = Date.now();
        const dialog = await this.dialogProbe().catch(() => null);
        if (dialog && !fs.existsSync(resultPath)) {
          ipcLog.warn(`Command ${requestId}: ${dialog}`);
          // The script waits on the dialog and runs on once it is answered.
          throw new DialogPendingError(this.markRunning(requestId, tool, startTime, Date.now() - startTime), dialog);
        }
      }

      // Progressive backoff: double interval, cap at max
      await this._sleep(pollInterval);
      pollInterval = Math.min(pollInterval * 2, this.config.maxPollIntervalMs);
    }

    // The result may have arrived during the last sleep.
    if (fs.existsSync(resultPath)) {
      const result = await this._readResultWithRetry(resultPath, requestId);
      if (result) {
        if (this.config.deleteResultAfterRead) this.removeQuietly(resultPath);
        this.removeQuietly(path.join(this.resultsDir, requestId + STARTED_SUFFIX));
        return result;
      }
    }

    const dialog = this.dialogProbe ? await this.dialogProbe().catch(() => null) : null;
    if (this.hasStarted(requestId) || dialog) {
      // The script runs on in CODESYS (R2): not a failure, the outcome is unknown.
      const running = this.markRunning(requestId, tool, startTime, timeout);
      ipcLog.warn(`Command ${requestId} (${running.tool}) still running after ${timeout} ms`);
      if (dialog) throw new DialogPendingError(running, dialog);
      throw new StillRunningError(running);
    }

    // Never started: the watcher did not take it. Withdraw it so it cannot run later.
    this._cleanupCommandFiles(requestId);
    throw new Error(
      `Command ${requestId} timed out after ${timeout}ms: CODESYS did not start it (the watcher is busy or not running). Nothing was run.`
    );
  }

  /**
   * Read result file with retry for corrupted/partial JSON.
   * Up to 3 attempts with 100ms delay between.
   */
  private async _readResultWithRetry(
    resultPath: string,
    requestId: string
  ): Promise<IpcResult | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const content = fs.readFileSync(resultPath, 'utf-8');
        const result: IpcResult = JSON.parse(content);
        if (result.requestId === requestId) {
          return result;
        }
        ipcLog.warn(
          `Result file requestId mismatch: expected ${requestId}, got ${result.requestId}`
        );
        return null;
      } catch (err) {
        if (attempt < 2) {
          ipcLog.debug(
            `Result read attempt ${attempt + 1} failed, retrying in 100ms...`
          );
          await this._sleep(100);
        } else {
          ipcLog.warn(
            `Failed to read result after 3 attempts for ${requestId}: ${err}`
          );
          return null;
        }
      }
    }
    return null;
  }

  /** Clean up command files for a given request */
  private _cleanupCommandFiles(requestId: string): void {
    const scriptPath = path.join(this.commandsDir, `${requestId}.py`);
    const commandPath = path.join(
      this.commandsDir,
      `${requestId}.command.json`
    );
    try {
      if (fs.existsSync(scriptPath)) fs.unlinkSync(scriptPath);
    } catch { /* ignore */ }
    try {
      if (fs.existsSync(commandPath)) fs.unlinkSync(commandPath);
    } catch { /* ignore */ }
  }

  /** Remove the entire session directory */
  async cleanup(): Promise<void> {
    try {
      fs.rmSync(this.config.baseDir, { recursive: true, force: true });
      ipcLog.info(`Session directory cleaned up: ${this.config.baseDir}`);
    } catch (err) {
      ipcLog.warn(`Failed to clean up session directory: ${err}`);
    }
  }

  private _sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
