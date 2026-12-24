/**
 * CODESYS launcher — spawns CODESYS with UI and watcher script,
 * tracks process lifecycle, delegates to IPC for command execution.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn, ChildProcess } from 'child_process';
import { v4 as uuidv4 } from 'uuid';
import { LauncherConfig, LauncherStatus, CodesysState, IpcResult, ScriptExecutor } from './types';
import { IpcClient, DEFAULT_IPC_CONFIG } from './ipc';
import { ScriptManager } from './script-manager';
import { launcherLog } from './logger';
import { checkPidIdentity, checkPidIdentityAsync } from './process-check';
import { findBlockingDialog } from './dialog-probe';

const SESSION_DIR_PREFIX = 'codesys-mcp';
// Cold first-launch of CODESYS V3.5 SP16 Patch 5 takes ~120s on a bench PC
// before the watcher writes ready.signal. Default was 60s, which landed us
// in 'error' state every time. Override via CODESYS_MCP_READY_TIMEOUT_MS.
const READY_TIMEOUT_MS = Number(process.env.CODESYS_MCP_READY_TIMEOUT_MS) > 0
  ? Number(process.env.CODESYS_MCP_READY_TIMEOUT_MS)
  : 180_000;
const READY_POLL_MS = 500;
const SHUTDOWN_WAIT_MS = 5_000;
const HEALTH_CHECK_INTERVAL_MS = 5_000;

export class CodesysLauncher implements ScriptExecutor {
  private config: LauncherConfig;
  private state: CodesysState = 'stopped';
  private pid: number | null = null;
  private sessionId: string | null = null;
  private ipcDir: string | null = null;
  private ipcClient: IpcClient | null = null;
  private process: ChildProcess | null = null;
  private startedAt: number | null = null;
  private lastError: string | null = null;
  private healthInterval: ReturnType<typeof setInterval> | null = null;
  private stateChangeCallbacks: Array<(state: CodesysState) => void> = [];

  constructor(config: LauncherConfig) {
    this.config = config;
  }

  /**
   * Scan %TEMP%/codesys-mcp/ for an existing live session and
   * adopt it. Used at first launch() after an MCP-server restart, where the
   * previous server left a perfectly good CODESYS+watcher running but the
   * fresh CodesysLauncher has no PID recorded. Returns true if a session
   * was adopted (state set to 'ready'), false otherwise.
   *
   * Adoption rules:
   *   - The session's ready.signal must exist and parse as JSON.
   *   - The PID recorded in ready.signal must still be alive AND its image
   *     name must be the configured CODESYS exe (guards against PID reuse).
   *   - The recorded profile must match config.profileName (skip if mismatched).
   *   - When multiple candidates exist, prefer the most-recently-modified
   *     ready.signal (newest live session).
   */
  private async tryAdoptExistingSession(): Promise<boolean> {
    try {
      const sessionsRoot = path.join(os.tmpdir(), SESSION_DIR_PREFIX);
      if (!fs.existsSync(sessionsRoot)) return false;
      const entries = fs.readdirSync(sessionsRoot, { withFileTypes: true });
      const candidates: Array<{ dir: string; pid: number; sig: string; mtime: number }> = [];
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const dir = path.join(sessionsRoot, ent.name);
        const sigPath = path.join(dir, 'ready.signal');
        if (!fs.existsSync(sigPath)) continue;
        let parsed: { pid?: number; python_version?: string } = {};
        try {
          parsed = JSON.parse(fs.readFileSync(sigPath, 'utf-8'));
        } catch {
          continue; // malformed ready.signal — skip
        }
        if (typeof parsed.pid !== 'number') continue;
        // Profile gate: ready.signal records python_version including the
        // profile string. Require config.profileName to appear in it.
        if (parsed.python_version && this.config.profileName &&
            !parsed.python_version.includes(this.config.profileName)) {
          continue;
        }
        // Liveness + identity check. A bare process.kill(pid, 0) accepts a
        // reused PID owned by an unrelated program; then every call times
        // out and shutdown would taskkill that program. Only a confirmed
        // CODESYS exe is adopted; 'unknown' falls back to a fresh spawn.
        const identity = checkPidIdentity(parsed.pid, this.config.codesysPath);
        if (identity !== 'match') {
          if (identity === 'mismatch') {
            launcherLog.warn(`Skipping session ${ent.name}: PID ${parsed.pid} now belongs to another program (PID reuse)`);
          }
          continue;
        }
        const mtime = fs.statSync(sigPath).mtimeMs;
        candidates.push({ dir, pid: parsed.pid, sig: sigPath, mtime });
      }
      if (candidates.length === 0) return false;
      candidates.sort((a, b) => b.mtime - a.mtime);
      const chosen = candidates[0];
      launcherLog.info(`Adopting existing session: PID ${chosen.pid} dir ${chosen.dir}`);
      this.sessionId = path.basename(chosen.dir);
      this.ipcDir = chosen.dir;
      this.ipcClient = new IpcClient({ baseDir: this.ipcDir, ...DEFAULT_IPC_CONFIG });
      this.ipcClient.setDialogProbe(() => this.findDialog());
      this.ipcClient.setDeathProbe(() => this.deathReason());
      await this.ipcClient.ensureDirectories();
      this.pid = chosen.pid;
      this.process = null; // we didn't spawn it; no ChildProcess handle
      this.startedAt = chosen.mtime;
      this.lastError = null;
      this.setState('ready');
      this.startHealthMonitor();
      return true;
    } catch (err) {
      launcherLog.warn(`Adoption scan failed: ${err}`);
      return false;
    }
  }

  /** Launch CODESYS with UI and watcher script */
  async launch(): Promise<void> {
    if (this.state === 'ready' || this.state === 'launching') {
      launcherLog.warn(`Cannot launch: state is ${this.state}`);
      return;
    }

    // First: try to adopt an existing live session left by a previous MCP
    // server process. This closes out the "orphan CODESYS on MCP restart"
    // problem — without it, a /mcp reconnect spawns a second CODESYS on top
    // of the live one and they fight for project lockfiles. Only runs on a
    // genuinely fresh launcher (no PID recorded yet); after that the
    // error-recovery path below handles same-process retries.
    if (this.pid === null && this.state === 'stopped') {
      if (await this.tryAdoptExistingSession()) {
        return;
      }
    }

    // Recovery path: we previously timed out, but the CODESYS process the
    // launcher spawned is still alive and its watcher has now written
    // ready.signal (or is about to). Re-attach rather than spawning a fresh
    // CODESYS on top — two instances would fight for project lockfiles. Cold
    // SP16 P5 launches frequently exceed the historical 60s budget, so this
    // path also covers the "MCP gave up too early" case independently of the
    // timeout bump above.
    if (this.state === 'error' && this.pid !== null && this.ipcDir && this.ipcClient) {
      const stillAlive = this.isRunning();
      if (stillAlive) {
        const readyNow = await this.ipcClient.isReady();
        if (readyNow) {
          launcherLog.info(`Recovery: live PID ${this.pid} watcher already ready; attaching`);
          this.lastError = null;
          if (this.startedAt === null) this.startedAt = Date.now();
          this.setState('ready');
          this.startHealthMonitor();
          return;
        }
        launcherLog.warn(`Recovery: PID ${this.pid} alive but watcher not ready yet — polling without respawn`);
        this.setState('launching');
        const recoverStart = Date.now();
        while (Date.now() - recoverStart < READY_TIMEOUT_MS) {
          if (await this.ipcClient.isReady()) {
            this.lastError = null;
            if (this.startedAt === null) this.startedAt = Date.now();
            this.setState('ready');
            launcherLog.info('CODESYS watcher is ready (recovery path)');
            this.startHealthMonitor();
            return;
          }
          await this.sleep(READY_POLL_MS);
        }
        this.lastError = `Recovery: PID ${this.pid} still no ready.signal after ${READY_TIMEOUT_MS}ms`;
        this.setState('error');
        throw new Error(this.lastError);
      }
      // Recorded PID is dead — clear it and fall through to a fresh spawn.
      launcherLog.info(`Recovery: PID ${this.pid} no longer alive; spawning fresh`);
      this.pid = null;
      this.process = null;
    }

    // Validate CODESYS exe exists
    if (!fs.existsSync(this.config.codesysPath)) {
      const err = `CODESYS executable not found: ${this.config.codesysPath}`;
      this.setState('error');
      this.lastError = err;
      throw new Error(err);
    }

    // Optional: kill any pre-existing CODESYS.exe before launching. This is
    // only useful in dev to clean up after an MCP server restart that left
    // the old CODESYS detached and holding a project lock. It is OFF by
    // default because killing an unrelated CODESYS instance the user is
    // working in would lose unsaved work. Opt in with --kill-existing-codesys.
    if (this.config.killExistingCodesys === true && process.platform === 'win32') {
      try {
        const { execSync } = require('child_process');
        const exeBase = path.basename(this.config.codesysPath);
        try {
          execSync(`taskkill /F /T /IM "${exeBase}"`, { timeout: 10_000, stdio: 'ignore' });
          launcherLog.info(`Killed pre-existing ${exeBase} processes (opted-in via --kill-existing-codesys).`);
          await this.sleep(2_000);
        } catch {
          // Most common failure: no process found. That's the normal case.
        }
      } catch (killErr) {
        launcherLog.warn(`Pre-launch kill skipped: ${killErr}`);
      }
    }

    this.setState('launching');
    this.sessionId = uuidv4();
    this.ipcDir = path.join(os.tmpdir(), SESSION_DIR_PREFIX, this.sessionId);

    launcherLog.info(`Session ${this.sessionId} — IPC dir: ${this.ipcDir}`);

    // Create IPC client and directories
    this.ipcClient = new IpcClient({
      baseDir: this.ipcDir,
      ...DEFAULT_IPC_CONFIG,
    });
    this.ipcClient.setDialogProbe(() => this.findDialog());
    this.ipcClient.setDeathProbe(() => this.deathReason());
    await this.ipcClient.ensureDirectories();

    // Prepare watcher script with interpolated IPC path. ScriptManager.
    // interpolate() now Python-escapes the value, so no manual pre-escape.
    const scriptManager = new ScriptManager();
    const watcherTemplate = scriptManager.loadTemplate('watcher');
    const watcherContent = scriptManager.interpolate(watcherTemplate, {
      IPC_BASE_DIR: this.ipcDir,
    });

    // Write interpolated watcher to IPC directory
    const watcherPath = path.join(this.ipcDir, 'watcher.py');
    fs.writeFileSync(watcherPath, watcherContent, 'utf-8');

    // Build CODESYS args. Pass argv directly (no shell) so this.process.pid
    // is the real CODESYS PID rather than a wrapping cmd.exe shell PID.
    // CODESYS expects the VALUE quoted (--profile="CODESYS V3.5 SP20 Patch 5").
    // Node's default quoting wraps the whole argument
    // ("--profile=CODESYS V3.5 ..."), which CODESYS does not recognise, so it
    // shows the profile selection dialog. Hence windowsVerbatimArguments
    // below and the explicit quotes here (same form as headless.ts).
    const codesysArgs = [
      `--profile="${this.config.profileName}"`,
      `--runscript="${watcherPath}"`,
    ];
    const codesysDir = path.dirname(this.config.codesysPath);

    launcherLog.info(`Spawning: ${this.config.codesysPath} ${codesysArgs.join(' ')}`);

    // Spawn CODESYS detached with UI visible
    this.process = spawn(this.config.codesysPath, codesysArgs, {
      detached: true,
      shell: false,
      windowsVerbatimArguments: true,
      // Verbatim mode does not quote argv[0] either; the exe path has spaces.
      argv0: `"${this.config.codesysPath}"`,
      windowsHide: false,
      stdio: 'ignore',
      cwd: codesysDir,
    });

    this.pid = this.process.pid ?? null;
    this.process.unref();

    launcherLog.info(`CODESYS spawned with PID ${this.pid}`);

    // Handle process exit
    this.process.on('exit', (code) => {
      launcherLog.warn(`CODESYS process exited with code ${code}`);
      if (this.state !== 'stopping') {
        this.lastError = `CODESYS exited unexpectedly (code ${code})`;
        this.setState('error');
      }
      this.pid = null;
      this.process = null;
    });

    // Poll for ready.signal
    const readyStart = Date.now();
    while (Date.now() - readyStart < READY_TIMEOUT_MS) {
      if (await this.ipcClient.isReady()) {
        this.setState('ready');
        this.startedAt = Date.now();
        launcherLog.info('CODESYS watcher is ready');
        this.startHealthMonitor();
        return;
      }
      await this.sleep(READY_POLL_MS);
    }

    // Timeout — watcher never signaled ready
    this.lastError = `Watcher did not signal ready within ${READY_TIMEOUT_MS}ms`;
    this.setState('error');
    throw new Error(this.lastError);
  }

  /** Graceful shutdown */
  async shutdown(): Promise<void> {
    if (this.state === 'stopped' || this.state === 'stopping') return;

    this.setState('stopping');
    this.stopHealthMonitor();

    // Try to close projects and quit CODESYS gracefully via script
    if (this.ipcClient && this.state !== 'error') {
      try {
        launcherLog.info('Sending quit script to close projects and exit CODESYS...');
        await this.ipcClient.sendCommand(`
import sys
try:
    import scriptengine as se
    # Close all open projects without saving (save should be done before shutdown)
    for p in list(se.projects):
        try:
            p.close()
        except:
            pass
    print("Projects closed")
except:
    pass
# Request CODESYS to quit
try:
    import scriptengine as se
    se.system.exit()
except:
    pass
print("SCRIPT_SUCCESS")
sys.exit(0)
`, 10_000);
      } catch {
        launcherLog.debug('Quit script timed out or failed (expected if CODESYS exits)');
      }
    }

    // Send terminate signal to watcher
    if (this.ipcClient) {
      try {
        await this.ipcClient.sendTerminate();
      } catch {
        launcherLog.warn('Failed to send terminate signal');
      }
    }

    // Wait for process exit
    if (this.pid !== null) {
      const waitStart = Date.now();
      while (Date.now() - waitStart < SHUTDOWN_WAIT_MS) {
        if (!this.isRunning()) break;
        await this.sleep(500);
      }

      // Force kill if still alive
      // Never taskkill a PID that is not confirmed to be our CODESYS exe.
      const killable = this.pid !== null && this.isRunning() &&
        checkPidIdentity(this.pid, this.config.codesysPath) === 'match';
      if (this.pid !== null && this.isRunning() && !killable) {
        launcherLog.warn(`Not force-killing PID ${this.pid}: not confirmed as ${path.basename(this.config.codesysPath)}`);
      }
      if (killable && this.pid !== null) {
        launcherLog.warn('Force-killing CODESYS process');
        try {
          // On Windows, use taskkill for reliable process termination
          if (process.platform === 'win32') {
            const { execSync } = require('child_process');
            try {
              // First try graceful close (WM_CLOSE)
              execSync(`taskkill /PID ${this.pid}`, { timeout: 5000, stdio: 'ignore' });
              await this.sleep(3_000);
            } catch { /* ignore */ }
            if (this.isRunning()) {
              // Force kill
              try {
                execSync(`taskkill /F /PID ${this.pid}`, { timeout: 5000, stdio: 'ignore' });
              } catch { /* ignore */ }
            }
          } else if (this.process) {
            this.process.kill('SIGTERM');
            await this.sleep(2_000);
            if (this.isRunning() && this.process) {
              this.process.kill('SIGKILL');
            }
          }
        } catch {
          launcherLog.warn('Failed to kill CODESYS process');
        }
      }
    }

    // Clean up IPC directory
    if (this.ipcClient) {
      await this.ipcClient.cleanup();
    }

    this.pid = null;
    this.process = null;
    this.ipcClient = null;
    this.setState('stopped');
    launcherLog.info('Shutdown complete');
  }

  /** Execute a script through the IPC channel */
  async executeScript(content: string, timeoutMs?: number): Promise<IpcResult> {
    if (this.state !== 'ready' || !this.ipcClient) {
      throw new Error(`Cannot execute script: launcher state is '${this.state}'`);
    }
    return this.ipcClient.sendCommand(content, timeoutMs);
  }

  /**
   * 'CODESYS dialog is open: <title> – <text> [buttons]' when a modal dialog
   * blocks the IDE, else null. Read-only; see dialog-probe.ts.
   */
  async findDialog(): Promise<string | null> {
    if (this.pid === null || !this.ipcDir) return null;
    return findBlockingDialog(this.pid, this.ipcDir);
  }

  /** Get current launcher status */
  getStatus(): LauncherStatus {
    return {
      state: this.state,
      pid: this.pid,
      sessionId: this.sessionId,
      ipcDir: this.ipcDir,
      startedAt: this.startedAt,
      lastError: this.lastError,
    };
  }

  /**
   * Check if the CODESYS process is still alive. A PID now owned by another
   * program counts as dead; 'unknown' (tasklist failed) counts as alive.
   */
  isRunning(): boolean {
    if (this.pid === null) return false;
    const identity = checkPidIdentity(this.pid, this.config.codesysPath);
    return identity === 'match' || identity === 'unknown';
  }

  /** Register callback for state changes */
  onStateChange(callback: (state: CodesysState) => void): void {
    this.stateChangeCallbacks.push(callback);
  }

  private setState(state: CodesysState): void {
    const prev = this.state;
    this.state = state;
    if (prev !== state) {
      launcherLog.info(`State: ${prev} -> ${state}`);
      for (const cb of this.stateChangeCallbacks) {
        try { cb(state); } catch { /* ignore callback errors */ }
      }
    }
  }

  /** Why CODESYS is gone (exit event or health check), null while it runs or stops on request. */
  private deathReason(): string | null {
    return this.state === 'error' && this.pid === null ? (this.lastError ?? 'CODESYS process ended') : null;
  }

  private startHealthMonitor(): void {
    let checking = false;
    this.healthInterval = setInterval(async () => {
      if (this.state !== 'ready' || this.pid === null || checking) return;
      // Async tasklist so the 5 s check does not block the event loop.
      checking = true;
      const pid = this.pid;
      let identity;
      try {
        identity = await checkPidIdentityAsync(pid, this.config.codesysPath);
      } finally {
        checking = false;
      }
      if (identity === 'match' || identity === 'unknown') return;
      if (this.state === 'ready' && this.pid === pid) {
        launcherLog.error(identity === 'mismatch'
          ? `Health check: PID ${pid} now belongs to another program; CODESYS is gone`
          : 'Health check: CODESYS process died');
        this.lastError = 'CODESYS process died unexpectedly';
        this.pid = null;
        this.process = null;
        this.setState('error');
        this.stopHealthMonitor();
      }
    }, HEALTH_CHECK_INTERVAL_MS);
  }

  private stopHealthMonitor(): void {
    if (this.healthInterval) {
      clearInterval(this.healthInterval);
      this.healthInterval = null;
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
