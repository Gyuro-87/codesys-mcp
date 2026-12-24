/**
 * File-based IPC transport layer.
 * Writes command files, polls for result files, with command serialization.
 */

import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { IpcConfig, IpcResult, IpcCommand, RequestId } from './types';
import { ipcLog } from './logger';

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
   */
  async sendCommand(scriptContent: string, timeoutMs?: number): Promise<IpcResult> {
    await this.mutex.acquire();
    try {
      return await this._sendCommandInternal(scriptContent, timeoutMs);
    } finally {
      this.mutex.release();
    }
  }

  private async _sendCommandInternal(
    scriptContent: string,
    timeoutMs?: number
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
          throw new Error(dialog + DIALOG_PENDING_NOTE);
        }
      }

      // Progressive backoff: double interval, cap at max
      await this._sleep(pollInterval);
      pollInterval = Math.min(pollInterval * 2, this.config.maxPollIntervalMs);
    }

    // Timeout — clean up command files
    this._cleanupCommandFiles(requestId);

    const dialog = this.dialogProbe ? await this.dialogProbe().catch(() => null) : null;
    if (dialog) throw new Error(dialog + DIALOG_PENDING_NOTE);
    throw new Error(
      `Command ${requestId} timed out after ${timeout}ms waiting for result`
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
