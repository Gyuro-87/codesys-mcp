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
import { IpcClient, DEFAULT_IPC_CONFIG, RunningCommand, LateResult, BusyError, StillRunningError, DialogPendingError, DIALOG_PENDING_NOTE } from './ipc';
import { ScriptManager } from './script-manager';
import { launcherLog } from './logger';
import { checkPidIdentity, checkPidIdentityAsync } from './process-check';
import { findBlockingDialog } from './dialog-probe';

const SESSION_DIR_PREFIX = 'codesys-mcp';
/** Written into the session dir by a server while it decides whether to close CODESYS. */
export const STOPPING_SIGNAL = 'stopping.signal';
// Cold first-launch of CODESYS V3.5 SP16 Patch 5 takes ~120s on a bench PC
// before the watcher writes ready.signal. Default was 60s, which landed us
// in 'error' state every time. Override via CODESYS_MCP_READY_TIMEOUT_MS.
const READY_TIMEOUT_MS = Number(process.env.CODESYS_MCP_READY_TIMEOUT_MS) > 0
  ? Number(process.env.CODESYS_MCP_READY_TIMEOUT_MS)
  : 180_000;
const READY_POLL_MS = 500;
const SHUTDOWN_WAIT_MS = 5_000;
// No exit event when CODESYS is started outside our process tree: the health
// check is what notices a dead CODESYS, so it runs more often than before.
const HEALTH_CHECK_INTERVAL_MS = 2_000;
const UNSAVED_CHECK_TIMEOUT_MS = 15_000;
/** shutdown_codesys(unsaved: 'save'): saving a big project takes longer than the check. */
export const SAVE_TIMEOUT_MS = 120_000;

/**
 * What shutdown() does with unsaved changes (0.23.0, spec 2.1):
 * - refuse: nothing is closed when a project has unsaved changes (or the check gets no answer);
 * - save: save them, then close; nothing is closed if a save fails;
 * - discard: close without saving (also when the check gets no answer);
 * - keep: the server stops by itself: CODESYS stays open when anything is unsaved or unknown.
 */
export type UnsavedMode = 'refuse' | 'save' | 'discard' | 'keep';

export interface ShutdownOutcome {
  /** CODESYS was closed. */
  closed: boolean;
  /** Projects with unsaved changes (before saving / discarding). */
  unsaved: string[];
  /** false: the unsaved check got no answer (busy, dialog, no watcher). */
  checked: boolean;
  /** Why CODESYS was not closed, or what was saved. */
  note: string;
  /** 'save': saving still runs in CODESYS after its limit; the script closes CODESYS when it ends. */
  pending?: 'save';
  /** Applications logged in to a PLC: nothing was closed (closing would ask to log out in a dialog). */
  loggedIn?: string[];
}

/** Answer of the unsaved check: 'UNSAVED_JSON: {"unsaved":[...],"saved":[...],"saveError":...}'. */
export function parseUnsavedLine(output: string): { unsaved: string[]; saved: string[]; saveError: string | null; kept: boolean; loggedIn: string[] } | null {
  const m = output.match(/^UNSAVED_JSON: (.+)$/m);
  if (!m) return null;
  try {
    const j = JSON.parse(m[1]);
    return {
      unsaved: Array.isArray(j.unsaved) ? j.unsaved.map(String) : [],
      saved: Array.isArray(j.saved) ? j.saved.map(String) : [],
      saveError: j.saveError ? String(j.saveError) : null,
      kept: !!j.kept,
      loggedIn: Array.isArray(j.loggedIn) ? j.loggedIn.map(String) : [],
    };
  } catch {
    return null;
  }
}

/**
 * IronPython: list projects with unsaved changes; with SAVE save them first;
 * with QUIT close everything and exit CODESYS, unless GUARD and something is
 * unsaved, or an application is logged in to a PLC (then 'kept'). ASCII only.
 * Logged in: closing a project asks "This operation will close all connections
 * and logout from all applications" in a modal dialog (0.23.1, F4: a clean
 * /mcp while connected blocked CODESYS on it), so nothing is closed then,
 * whatever the mode. A login state that cannot be read counts as logged in.
 */
export function unsavedScript(opts: { save: boolean; quit: boolean; guard: boolean; answerFile?: string }): string {
  // The answer also goes to a file: when the script quits CODESYS, the watcher
  // never writes the result, and the server still has to say what was saved.
  const answerFile = opts.answerFile ? `u${JSON.stringify(opts.answerFile)}` : 'None';
  return `
import sys, json
import scriptengine as se
SAVE = ${opts.save ? 'True' : 'False'}
QUIT = ${opts.quit ? 'True' : 'False'}
GUARD = ${opts.guard ? 'True' : 'False'}
def _p(p):
    try:
        return p.path
    except Exception:
        return '?'
unsaved = []
for p in list(se.projects.all):
    try:
        d = p.dirty
    except Exception:
        d = True
    if d:
        unsaved.append(_p(p))
saved = []
save_error = None
if SAVE:
    for p in list(se.projects.all):
        try:
            if p.dirty:
                p.save()
                saved.append(_p(p))
        except Exception as e:
            save_error = '%s: %s' % (_p(p), e)
            break
try:
    _mcp_logged_in
except NameError:
    def _mcp_logged_in():
        try:
            import System
            from System.Reflection import BindingFlags
        except ImportError:
            return []
        try:
            asms = [a for a in System.AppDomain.CurrentDomain.GetAssemblies() if a.GetName().Name == 'OnlineManager.plugin']
            env = asms[0].GetType('_3S.CoDeSys.OnlineManager.APEnvironment')
            om = env.GetProperty('OnlineMgr', BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static).GetValue(None, None)
            names = []
            for a in om.GetLoggedInApplications(False):
                prop = a.GetType().GetProperty('ApplicationName', BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance)
                names.append(str(prop.GetValue(a, None)) if prop is not None else '?')
            return names
        except Exception as e:
            return ['unknown (%s)' % e]
logged_in = _mcp_logged_in()
kept = False
if QUIT and (save_error is not None or logged_in or (GUARD and unsaved and not SAVE)):
    kept = True
ANSWER = json.dumps({'unsaved': unsaved, 'saved': saved, 'saveError': save_error, 'kept': kept, 'loggedIn': logged_in}, ensure_ascii=False)
ANSWER_FILE = ${answerFile}
if ANSWER_FILE:
    try:
        import io
        f = io.open(ANSWER_FILE, 'w', encoding='utf-8')
        f.write(u'' + ANSWER)
        f.close()
    except Exception:
        pass
print('UNSAVED_JSON: ' + ANSWER)
print('SCRIPT_SUCCESS')
sys.stdout.flush()
if QUIT and not kept:
    for p in list(se.projects.all):
        try:
            p.close()
        except Exception:
            pass
    try:
        se.system.exit()
    except Exception:
        pass
sys.exit(0)
`;
}

/** Answer file of the shutdown script (same shape as the UNSAVED_JSON line), or null. */
function readUnsavedAnswer(file: string): ReturnType<typeof parseUnsavedLine> {
  try {
    return parseUnsavedLine('UNSAVED_JSON: ' + fs.readFileSync(file, 'utf-8'));
  } catch {
    return null;
  }
}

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
  /** A quit was requested (shutdown): the process ending is the expected outcome, not an error (F3). */
  private quitting = false;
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
        // A server that is stopping may still close this CODESYS (/mcp starts the
        // next server 0.6 s after closing the old one's stdin, probe L3).
        const cpid = parsed.pid;
        const verdict = await waitForStoppingServer(dir, () => isPidAlive(cpid));
        if (verdict === 'closed') {
          launcherLog.info(`Skipping session ${ent.name}: its server closed CODESYS while stopping`);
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
      await this.ipcClient.cleanStaleFiles();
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

    // Outside our process tree (probe L3): Claude Code ends the whole tree of
    // the server on /mcp and on exit, which killed CODESYS with unsaved work.
    // Started through a short-lived PowerShell, CODESYS has no living parent in
    // the tree and survives; the next server adopts it.
    const outside = process.platform === 'win32'
      ? await spawnOutsideTree(this.config.codesysPath, codesysArgs, codesysDir)
      : null;
    if (outside !== null) {
      this.process = null;
      this.pid = outside;
      launcherLog.info(`CODESYS started outside the server's process tree, PID ${this.pid}`);
    } else {
      if (process.platform === 'win32') {
        launcherLog.warn('Could not start CODESYS outside the process tree; it ends with the server (/mcp, exit).');
      }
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
    }

    // Poll for ready.signal
    const readyStart = Date.now();
    while (Date.now() - readyStart < READY_TIMEOUT_MS) {
      if (this.process === null && this.pid !== null && !this.isRunning()) {
        this.lastError = `CODESYS (PID ${this.pid}) ended before the watcher was ready`;
        this.pid = null;
        this.setState('error');
        throw new Error(this.lastError);
      }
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

  /** Projects with unsaved changes, or null when the check gets no answer (busy, dialog, not ready). */
  async unsavedProjects(timeoutMs = UNSAVED_CHECK_TIMEOUT_MS): Promise<string[] | null> {
    if (this.state !== 'ready' || !this.ipcClient) return null;
    try {
      const r = await this.ipcClient.sendCommand(unsavedScript({ save: false, quit: false, guard: false }), timeoutMs);
      return parseUnsavedLine(r.output)?.unsaved ?? null;
    } catch (err) {
      launcherLog.warn(`Unsaved check got no answer: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * Shutdown. With unsaved changes, `unsaved` decides (see UnsavedMode);
   * 'discard' is the old behaviour (close everything without saving).
   */
  async shutdown(unsaved: UnsavedMode = 'discard'): Promise<ShutdownOutcome> {
    if (this.state === 'stopped' || this.state === 'stopping') {
      return { closed: true, unsaved: [], checked: true, note: 'CODESYS was not running.' };
    }

    // Close projects and quit CODESYS via script, after the unsaved check.
    // The marker tells a server that starts meanwhile to wait for the outcome
    // instead of adopting a CODESYS that is about to quit.
    const stopMarker = this.ipcDir ? path.join(this.ipcDir, STOPPING_SIGNAL) : null;
    if (stopMarker) {
      try { fs.writeFileSync(stopMarker, JSON.stringify({ serverPid: process.pid, at: Date.now() })); } catch { /* best effort */ }
    }
    const clearStopMarker = () => { if (stopMarker) { try { fs.unlinkSync(stopMarker); } catch { /* gone */ } } };
    let quitSent = false;
    let found: string[] = [];
    let checked = false;
    const answerFile = this.ipcDir ? path.join(this.ipcDir, 'shutdown-answer.json') : undefined;
    if (answerFile) { try { fs.unlinkSync(answerFile); } catch { /* none */ } }
    // From here CODESYS may quit at any moment (the quit script below): the
    // health check must not report that as a crash (F3). Cleared again on
    // every path where CODESYS stays open.
    this.quitting = true;
    if (this.ipcClient && this.state === 'ready') {
      try {
        launcherLog.info(`Sending quit script (unsaved changes: ${unsaved})...`);
        const r = await this.ipcClient.sendCommand(
          unsavedScript({ save: unsaved === 'save', quit: true, guard: unsaved === 'refuse' || unsaved === 'keep', answerFile }),
          unsaved === 'save' ? SAVE_TIMEOUT_MS : UNSAVED_CHECK_TIMEOUT_MS
        );
        const ans = parseUnsavedLine(r.output);
        if (ans) {
          checked = true;
          found = ans.unsaved;
          if (ans.kept) {
            const savedNote = ans.saved.length ? ` Saved: ${ans.saved.join(', ')}.` : '';
            const note = ans.saveError
              ? `Saving failed (${ans.saveError}); nothing was closed.`
              : ans.loggedIn.length
                ? `Logged in to a PLC (${ans.loggedIn.join(', ')}); nothing was closed, CODESYS stays open.${savedNote}`
                : `Unsaved changes in ${ans.unsaved.join(', ')}; CODESYS stays open.`;
            launcherLog.warn(`Shutdown: ${note}`);
            clearStopMarker();
            this.quitting = false;
            return { closed: false, unsaved: ans.unsaved, checked: true, note, loggedIn: ans.loggedIn };
          }
          quitSent = true;
        }
      } catch (err) {
        // No result: either CODESYS quit before the result was written, or
        // the check got no answer (busy, dialog). The process tells which.
        launcherLog.debug(`Quit script: ${err instanceof Error ? err.message : String(err)}`);
        // Saving outlived its limit: the script goes on and closes CODESYS when
        // saving ends (nothing is closed if saving fails). Not "stays open".
        if (unsaved === 'save' && err instanceof StillRunningError) {
          clearStopMarker();
          // Saving goes on and CODESYS quits by itself afterwards: keep quitting set.
          const secs = Math.round(SAVE_TIMEOUT_MS / 1000);
          const note = err instanceof DialogPendingError
            ? `Saving waits for a dialog in CODESYS (${err.message.replace(DIALOG_PENDING_NOTE, '')}). Once it is answered, saving goes on, then CODESYS closes the projects and quits by itself; if saving fails, nothing is closed.`
            : `Saving is still running in CODESYS after ${secs} s. When it ends, CODESYS closes the projects and quits by itself; if saving fails, nothing is closed.`;
          launcherLog.warn(`Shutdown: ${note}`);
          return { closed: false, unsaved: [], checked: false, note, pending: 'save' };
        }
        // BusyError: nothing was sent, CODESYS still runs a script; no need to wait
        // (on /mcp the server is killed about a second after its stdin closes).
        if (!(err instanceof BusyError)) {
          await this.sleep(1_000);
          if (!this.isRunning()) {
            quitSent = true;
            // CODESYS quit from the script before its result was written: the
            // answer file still says what was found and saved.
            const ans = answerFile ? readUnsavedAnswer(answerFile) : null;
            if (ans) {
              checked = true;
              found = ans.unsaved;
            }
          }
        }
      }
    }
    if (!quitSent && unsaved !== 'discard' && this.isRunning()) {
      const note = 'The unsaved-changes check got no answer (a script still runs or a dialog is open); CODESYS stays open.';
      launcherLog.warn(`Shutdown: ${note}`);
      clearStopMarker();
      this.quitting = false;
      return { closed: false, unsaved: found, checked, note };
    }

    this.setState('stopping');
    this.stopHealthMonitor();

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
    // A requested quit is not an error; an older error is history now.
    this.lastError = null;
    this.quitting = false;
    this.setState('stopped');
    launcherLog.info('Shutdown complete');
    return {
      closed: true, unsaved: found, checked,
      note: unsaved === 'save' && found.length ? `Saved: ${found.join(', ')}.` :
        found.length ? `Closed without saving: ${found.join(', ')}.` : '',
    };
  }

  /** Command still running in CODESYS after its limit (0.23.0). */
  getRunning(): RunningCommand | null {
    return this.ipcClient?.getRunning() ?? null;
  }

  /** Late results not shown yet (each once). */
  takeLateResults(): LateResult[] {
    return this.ipcClient?.takeLateResults() ?? [];
  }

  onLateResult(requestId: string, listener: (r: IpcResult) => void): void {
    this.ipcClient?.onLateResult(requestId, listener);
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
      this.processGone(pid, identity);
    }, HEALTH_CHECK_INTERVAL_MS);
  }

  /**
   * Health check found the CODESYS process gone. After a requested quit
   * (shutdown, also a save that outlived its limit and quits by itself) that
   * is the expected end: state 'stopped', no error (F3). Otherwise a crash.
   */
  private processGone(pid: number, identity: string): void {
    if (this.state !== 'ready' || this.pid !== pid) return;
    if (this.quitting) {
      launcherLog.info('Health check: CODESYS has quit as requested');
      this.lastError = null;
      this.quitting = false;
      this.pid = null;
      this.process = null;
      this.stopHealthMonitor();
      this.setState('stopped');
      return;
    }
    launcherLog.error(identity === 'mismatch'
      ? `Health check: PID ${pid} now belongs to another program; CODESYS is gone`
      : 'Health check: CODESYS process died');
    this.lastError = 'CODESYS process died unexpectedly';
    this.pid = null;
    this.process = null;
    this.setState('error');
    this.stopHealthMonitor();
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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Adoption guard. When the session's server is stopping (STOPPING_SIGNAL), wait
 * until CODESYS has quit ('closed'), the server kept it open (marker removed) or
 * the server is gone and CODESYS still runs a moment later ('adopt'). A marker
 * left by a killed server is removed. Without a marker: 'adopt' at once.
 */
export async function waitForStoppingServer(
  sessionDir: string,
  codesysAlive: () => boolean,
  opts: { maxWaitMs?: number; graceMs?: number; pollMs?: number } = {}
): Promise<'adopt' | 'closed'> {
  const marker = path.join(sessionDir, STOPPING_SIGNAL);
  if (!fs.existsSync(marker)) return 'adopt';
  const maxWait = opts.maxWaitMs ?? 20_000;
  const grace = opts.graceMs ?? 3_000;
  const poll = opts.pollMs ?? 250;
  let serverPid = 0;
  try { serverPid = Number(JSON.parse(fs.readFileSync(marker, 'utf-8')).serverPid) || 0; } catch { /* unreadable */ }
  const start = Date.now();
  let serverGoneAt: number | null = null;
  while (Date.now() - start < maxWait) {
    if (!codesysAlive()) return 'closed';
    if (!fs.existsSync(marker)) return 'adopt';
    const serverAlive = serverPid > 0 && serverPid !== process.pid && isPidAlive(serverPid);
    if (!serverAlive) {
      serverGoneAt ??= Date.now();
      if (Date.now() - serverGoneAt >= grace) break;
    }
    await new Promise((r) => setTimeout(r, poll));
  }
  if (!codesysAlive()) return 'closed';
  try { fs.unlinkSync(marker); } catch { /* gone */ }
  return 'adopt';
}

/**
 * Start CODESYS through a PowerShell that exits right away, so CODESYS is not
 * in the server's process tree (a tree kill of the server leaves it alive).
 * Returns the CODESYS PID, or null if that failed. Windows only.
 */
async function spawnOutsideTree(exe: string, args: string[], cwd: string): Promise<number | null> {
  const q = (v: string) => `'${v.replace(/'/g, "''")}'`;
  const ps =
    `$p = Start-Process -FilePath ${q(exe)} -ArgumentList ${q(args.join(' '))} ` +
    `-WorkingDirectory ${q(cwd)} -PassThru; [Console]::Out.Write($p.Id)`;
  const encoded = Buffer.from(ps, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    let out = '';
    let child: ChildProcess;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } resolve(null); }, 30_000);
    child.stdout?.on('data', (d) => { out += String(d); });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      const pid = Number(out.trim());
      resolve(code === 0 && Number.isInteger(pid) && pid > 0 ? pid : null);
    });
  });
}
