/**
 * Shared TypeScript types for codesys-mcp
 */

export type RequestId = string;
export type SessionId = string;

/** Command file written by Node.js to commands/ directory */
export interface IpcCommand {
  requestId: RequestId;
  scriptPath: string;
  timestamp: number;
  /** Tool that sent it; the watcher copies it into the start marker and the result (0.23.0). */
  tool?: string;
}

/** Result file written by watcher to results/ directory */
export interface IpcResult {
  requestId: RequestId;
  success: boolean;
  output: string;
  error: string;
  timestamp: number;
  /** Copied from the command by watcher 0.5.0+ (absent from older watchers). */
  tool?: string;
  /** When the watcher started the command, seconds since the epoch (watcher 0.5.0+). */
  startedAt?: number;
}

/** CODESYS process lifecycle state */
export type CodesysState = 'stopped' | 'launching' | 'ready' | 'stopping' | 'error';

/** Configuration for launching CODESYS */
export interface LauncherConfig {
  codesysPath: string;
  profileName: string;
  workspaceDir: string;
  /**
   * If true, runs `taskkill /F /T /IM CODESYS.exe` before spawning a new
   * instance. Useful in dev when MCP server restarts leave orphaned CODESYS
   * processes holding project locks. Off by default — never kill an external
   * CODESYS instance the user might be using.
   */
  killExistingCodesys?: boolean;
}

/** Runtime status of the CODESYS launcher */
export interface LauncherStatus {
  state: CodesysState;
  pid: number | null;
  sessionId: SessionId | null;
  ipcDir: string | null;
  startedAt: number | null;
  lastError: string | null;
}

/** IPC transport configuration */
export interface IpcConfig {
  baseDir: string;
  commandTimeoutMs: number;
  pollIntervalMs: number;
  maxPollIntervalMs: number;
  deleteResultAfterRead: boolean;
}

/** Full server configuration */
export interface ServerConfig extends LauncherConfig {
  autoLaunch: boolean;
  /** Persistent mode: start CODESYS on the first script call, not at startup. */
  lazyLaunch: boolean;
  keepAlive: boolean;
  timeoutMs: number;
  /** Persistent mode: run tool calls headless (--noUI) when no persistent
   *  instance is available. Off by default: calls then fail with a clear error. */
  fallbackHeadless: boolean;
  /** Register the eval_python tool (arbitrary IronPython in the IDE). */
  enableEval: boolean;
  /** Online gate (dev/SPEC_ONLINE_SAFETY.md 3.3): 'read-only' or 'confirm'. */
  onlinePolicy: 'read-only' | 'confirm';
  /** <gateway>[@host:port]/<node> entries on which gated actions run without confirmation. */
  trustedTargets: string[];
  /** Mark confirm_online_action with _meta anthropic/requiresUserInteraction (default true). */
  clientPrompt: boolean;
  verbose: boolean;
  debug: boolean;
  mode: ExecutionMode;
}

/** Script template parameters */
export type ScriptParams = Record<string, string>;

/** Execution mode */
export type ExecutionMode = 'persistent' | 'headless';

/** Reported execution state (get_codesys_status). */
export type ExecutionState = ExecutionMode | 'unavailable';

/** Interface for script executors (both persistent and headless) */
export interface ScriptExecutor {
  executeScript(content: string, timeoutMs?: number): Promise<IpcResult>;
}
