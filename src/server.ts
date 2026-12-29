/**
 * MCP Server — registers tools and resources for CODESYS automation.
 * Supports persistent (watcher-based) and headless (spawn-per-command) modes.
 */

import * as path from 'path';
import * as fs from 'fs';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ServerConfig, IpcResult, ScriptExecutor, ExecutionState } from './types';
import { CodesysLauncher } from './launcher';
import { StillRunningError } from './ipc';
import { tagToolHandlers } from './call-context';
import { HeadlessExecutor } from './headless';
import { ScriptManager } from './script-manager';
import { ExecutorProxy, UnavailableExecutor, rearmLazyOnError } from './executor-proxy';
import { parseResultJson, unreadableResultText } from './result-parser';
import {
  PouTextResult, PouEdit, SectionName, applyEdits, unifiedDiff, encodePayload, formatPouCode, formatReplaceResult,
} from './pou-edit';
import {
  ConfigureTaskPayload, ConfigureTaskResult, TaskListResult, validateConfigureTask, formatTaskList, formatConfigureTaskResult,
} from './tasks';
import { parseCompileOutput, formatCompileSummary, filterByObject, formatObjectCheck, CompileSummary } from './compile-messages';
import { ComposePayload, ComposeResult, validateCompose, formatComposeResult } from './pou-compose';
import { BrowseNode, formatBrowse } from './browse';
import { SearchResult, LibraryInfoResult, formatSearch, formatLibraryInfo } from './libdocs';
import { RefactorResult, checkIdentifier, formatRefactorResult } from './refactor';
import { serverLog, setLogLevel } from './logger';
import { credentialHint, deviceCredentialStatus } from './device-credentials';
import { formatReadVariable, ReadVariableResult } from './read-variable-format';
import { formatLibraryList, LibraryReference } from './libraries';
import { DeviceSpec, DeviceProjectResult, deviceProjectParams, formatDeviceProjectResult } from './project-create';
import {
  TextListRowInput, TextListSummary, TextListContent, SetTextListResult,
  encodeTextListPayload, formatTextListIndex, formatTextList, formatSetTextListResult,
} from './textlists';
import {
  AddElementSpec, UpdateElementSpec, VisuSummary, RawVisualization, CreateResult, InterfaceResult,
  AddResult, UpdateResult, DeleteResult, VisuValidationError, prepareAddElements, prepareUpdates,
  encodeVisuPayload, formatVisuIndex, formatVisualization, formatCreateResult, formatInterfaceResult,
  formatAddResult, formatUpdateResult, formatDeleteResult, formatElementTypes, StartMap, StartResult, formatStartResult,
} from './visu';
import { validateInterfaceDeclaration } from './visu-interface';
import {
  MAX_ONLINE_ITEMS, OnlinePayload, OnlineResult, encodeOnlinePayload, forcedFromOutput, formatOnlineResult,
  releasePayload, scriptErrorReason, appRefusal, valueItems,
} from './online-values';
import { Gate, formatTrustedTarget } from './online/gate';
import { AuditLog, auditPathFor, unfinishedActions } from './online/audit';
import { GateInfo, PreviewData, formatPreview, formatTarget, summaryLine } from './gate-preview';
import { DEFAULT_LIMIT, DEFAULT_MIN_SEVERITY, LogQuery, RawLog, SEVERITIES, exceptionLine, filterLog, formatLog, resetFinish } from './device-log';
import { COLLECT_HELPERS, Collected, collectParams, formatExport, fromCollected } from './mirror';
import { RawMirror } from './mirror/format';
import { loadSnapshot, writeSnapshot } from './mirror/writer';
import { diffSnapshots, formatDiff, formatObjects } from './mirror/diff';
import { ImportResult, formatImport, planImport } from './mirror/import';
import {
  ConflictMode, ExportXmlResult, ImportXmlResult, formatXmlExport, formatXmlImport, listXmlObjects,
} from './mirror/plcopen';

let SERVER_VERSION = '0.0.0';
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  SERVER_VERSION = require('../package.json').version;
} catch {
  // package.json not found at runtime; fall through with the placeholder.
}

/** compile_project: re-read compile messages until stable (precompile is asynchronous). */
const COMPILE_SETTLE_INTERVAL_MS = 1000;
const COMPILE_SETTLE_MAX_READS = 8;

/** Resolve a file path to an absolute normalized path */
function resolvePath(filePath: string, workspaceDir: string): string {
  return path.normalize(
    path.isAbsolute(filePath) ? filePath : path.join(workspaceDir, filePath)
  );
}

/** Sanitize a POU path (forward slashes, no leading/trailing slashes) */
function sanitizePouPath(pouPath: string): string {
  return pouPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

type PlainResponse = { content: Array<{ type: 'text'; text: string }>; isError: boolean };

/** Format an IpcResult into an MCP tool response */
function formatToolResponse(result: IpcResult, successMessage: string): PlainResponse {
  const success = result.success && result.output.includes('SCRIPT_SUCCESS');
  if (!success) return failureResponse(result);
  // An empty success text would read as "nothing, all right" (R3).
  if (!successMessage) return unreadableResponse('the tool produced no reply text.', false);
  return { content: [{ type: 'text' as const, text: successMessage }], isError: false };
}

/** Reply of a script that did not succeed: its output and error. */
function failureResponse(result: IpcResult): PlainResponse {
  // Refused before anything was done (_app_select: several applications,
  // unknown or ambiguous applicationName): the reason is the whole answer.
  const refused = appRefusal(result.output);
  if (refused) return { content: [{ type: 'text' as const, text: refused }], isError: true };
  const text = `Operation failed. Output:\n${result.output}${result.error ? '\nError: ' + result.error : ''}${credentialHint(result.output)}`;
  return { content: [{ type: 'text' as const, text }], isError: true };
}

/** The script succeeded, but its RESULT_JSON could not be read (R3): an error, never an empty reply. */
function unreadableResponse(reason: string, changing: boolean): PlainResponse {
  return { content: [{ type: 'text' as const, text: unreadableResultText(reason, changing) }], isError: true };
}

/** Check if a file exists (async) */
async function fileExists(filePath: string): Promise<boolean> {
  try {
    fs.statSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function startMcpServer(config: ServerConfig): Promise<void> {
  // Set log level
  if (config.debug) setLogLevel('debug');
  else if (config.verbose) setLogLevel('info');

  serverLog.info(`Starting CODESYS Persistent MCP Server v${SERVER_VERSION}`);
  serverLog.info(`Mode: ${config.mode}`);
  serverLog.info(`CODESYS Path: ${config.codesysPath}`);
  serverLog.info(`Profile: ${config.profileName}`);
  serverLog.info(`Workspace: ${config.workspaceDir}`);

  // Validate CODESYS path
  if (!fs.existsSync(config.codesysPath)) {
    throw new Error(`CODESYS executable not found: ${config.codesysPath}`);
  }

  // Initialize executor based on mode.
  //
  // IMPORTANT: We do NOT await launcher.launch() here. CODESYS persistent startup
  // takes ~30s, but the MCP `initialize` handshake from Claude Code times out long
  // before that — making the server look "Failed to connect" while a zombie CODESYS
  // process stays running. Instead we register tools, connect the stdio transport
  // immediately (so the handshake answers in milliseconds), then kick the launch
  // off in the background and swap the executor reference once it's ready.
  // Tool handlers below capture `executor` as a `let` binding, so reassignment
  // propagates without further changes.
  // Stable proxy reference. Tool handlers capture `executor` once (it's a
  // const) and never see the inner swap directly - the proxy gates every
  // executeScript on a readiness promise that's atomically updated whenever
  // the inner executor changes (see executor-proxy.ts for the contract).
  let launcher: CodesysLauncher | null = null;
  let executionMode: ExecutionState = config.mode;
  // What tool calls run on while no persistent instance is available:
  // headless (--noUI per call) only with --fallback-headless, otherwise a
  // fail-fast executor, so the caller never works headless without knowing it.
  const NOT_LAUNCHED =
    'CODESYS persistent instance is not running. Call launch_codesys (or restart the MCP server). ' +
    'Headless fallback is disabled; enable it with --fallback-headless.';
  const fallbackExecutor = (reason: string): ScriptExecutor =>
    config.mode === 'persistent' && !config.fallbackHeadless
      ? new UnavailableExecutor(reason)
      : new HeadlessExecutor(config);
  const fallbackState = (): ExecutionState =>
    config.mode === 'persistent' && !config.fallbackHeadless ? 'unavailable' : 'headless';
  const initialExecutor: ScriptExecutor = fallbackExecutor(NOT_LAUNCHED);
  const executor = new ExecutorProxy(initialExecutor);

  if (config.mode === 'persistent') {
    launcher = new CodesysLauncher(config);
    // Start on the fallback executor; we'll swap to the persistent launcher
    // once it's ready (see "Background auto-launch" block below).
    executionMode = fallbackState();
  }

  // Launch the persistent instance without awaiting it. The proxy gets a
  // readiness promise, so tool calls during the launch window block on it
  // before delegating - no race between swap and mid-flight executeScript
  // calls. Used by auto-launch (at startup) and lazy launch (first call).
  const startPersistentInBackground = (): void => {
    if (!launcher) return;
    const persistentLauncher = launcher;
    const launchReady = persistentLauncher.launch().then(
      () => {
        executionMode = 'persistent';
        serverLog.info('CODESYS persistent instance ready; executor switched.');
      },
      (err) => {
        const errMsg = err instanceof Error ? err.message : String(err);
        serverLog.error(`Persistent launch failed: ${errMsg}`);
        if (config.fallbackHeadless) {
          serverLog.warn('Continuing in headless mode (fallback).');
        } else {
          serverLog.error('Headless fallback disabled; tool calls fail until launch_codesys succeeds.');
          // Replace the startup executor so later calls carry the launch error.
          executor.swapNow(
            fallbackExecutor(
              `Persistent CODESYS launch failed: ${errMsg}. Fix the cause and call launch_codesys. ` +
                'Headless fallback is disabled (--fallback-headless).'
            )
          );
          executionMode = 'unavailable';
        }
        // Re-throw so the proxy keeps the fallback executor.
        throw err;
      }
    );
    executor.swap(persistentLauncher, launchReady);
  };

  // CODESYS ended while it was the active executor (closed by hand, quit by
  // the previous server's stop script after /mcp, crashed): in lazy mode the
  // next call starts it again instead of failing with "launcher state is
  // 'error'" until launch_codesys. A failed launch never gets here: during a
  // launch the active executor is still the previous one.
  if (launcher && config.lazyLaunch) {
    rearmLazyOnError(launcher, executor, () => fallbackExecutor(NOT_LAUNCHED), startPersistentInBackground, () => {
      executionMode = fallbackState();
      serverLog.warn('CODESYS ended; lazy launch re-armed, the next call starts it again.');
    });
  }

  const scriptManager = new ScriptManager();
  const workspaceDir = config.workspaceDir;

  // Create MCP server
  const server = new McpServer(
    {
      name: 'CODESYS Persistent MCP Server',
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        resources: { listChanged: true },
        tools: { listChanged: true },
      },
      instructions:
        'CODESYS V3.5 IDE tools. Before writing ST, read the resource codesys://guide/st-dialect (CODESYS specifics, ' +
        'frequent compiler errors); codesys://guide/workflow lists which tool fits which change. Edit with ' +
        'replace_in_pou / create_or_replace_pou, check with get_compile_messages(objectPath), build with compile_project.',
    }
  );

  // Note: using 'as any' cast on server for tool() calls to work around
  // TS2589 deep type instantiation with MCP SDK generics + Zod.
  const s = server as any;
  // Every handler runs with its tool name in context: a call that outlives its
  // limit is reported as "still running: <tool>" (0.23.0).
  tagToolHandlers(s);

  // Online gate and audit log (dev/SPEC_ONLINE_SAFETY.md step 2). Policy and
  // trusted targets come from the command line only; no tool changes them.
  const gate = new Gate<GatedSpec>({ policy: config.onlinePolicy, trustedTargets: config.trustedTargets });
  /** Audit files written by this server session (status: actions with unknown outcome). */
  const auditFiles = new Set<string>();
  const gateB64 = (o: unknown) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64');
  function unfinishedNote(files: Iterable<string>): string | null {
    const lines: string[] = [];
    for (const f of files) {
      for (const e of unfinishedActions(f)) lines.push(`  ${e.time} ${e.tool} (id ${e.id}) in ${f}`);
    }
    return lines.length
      ? `Online actions with unknown outcome (audit 'start' without 'done' / 'failed'; check the PLC):\n${lines.join('\n')}`
      : null;
  }

  /** Status lines: a command still running after its limit, and late results (each shown once). */
  function runningNote(): string | null {
    if (!launcher) return null;
    const at = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour12: false });
    const lines: string[] = [];
    const r = launcher.getRunning();
    if (r) {
      lines.push(`Still running in CODESYS: ${r.tool} since ${at(r.startedAt)} (${Math.round((Date.now() - r.startedAt) / 1000)} s); new calls are refused until it ends.`);
    }
    for (const l of launcher.takeLateResults()) {
      const how = l.success === null ? `outcome unknown: ${l.note}` : l.success ? 'succeeded' : 'failed';
      const err = l.success === false && l.result ? ` (${(l.result.error || l.result.output.match(/SCRIPT_ERROR: (.*)/)?.[1] || '').slice(0, 300)})` : '';
      lines.push(`Late result: ${l.tool} started ${at(l.startedAt)} ${how}${err} after ${Math.round((l.finishedAt - l.startedAt) / 1000)} s.`);
    }
    return lines.length ? lines.join('\n') : null;
  }

  // ─── Management Tools ────────────────────────────────────────────────

  s.tool(
    'launch_codesys',
    'Manually launch CODESYS with UI. Use when --no-auto-launch or --lazy-launch was set.',
    async () => {
      if (!launcher) {
        return {
          content: [{ type: 'text' as const, text: 'Persistent mode not configured. Use --mode persistent.' }],
          isError: true,
        };
      }
      try {
        await launcher.launch();
        executor.swapNow(launcher);
        executionMode = 'persistent';
        return {
          content: [{ type: 'text' as const, text: 'CODESYS launched successfully in persistent mode.' }],
          isError: false,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: 'text' as const, text: `Launch failed: ${msg}` }],
          isError: true,
        };
      }
    }
  );

  s.tool(
    'shutdown_codesys',
    'Shut down the persistent CODESYS instance. Refused while a project has unsaved changes unless unsaved is save or discard.',
    {
      unsaved: z.enum(['save', 'discard']).optional().describe(
        "Only needed when a project has unsaved changes: 'save' saves them first, 'discard' closes without saving. " +
        'Without it the call is refused and names the projects.'
      ),
    },
    async (args: { unsaved?: 'save' | 'discard' }) => {
      if (!launcher) {
        return {
          content: [{ type: 'text' as const, text: 'No persistent CODESYS instance to shut down.' }],
          isError: true,
        };
      }
      // Forces stay on the PLC after CODESYS exits (probe F6): name them.
      // Best effort, never logs in; a failure only drops the note.
      let forcedNote = '';
      try {
        const check = await executor.executeScript(
          scriptManager.prepareScriptWithHelpers('forced_before_shutdown', {}, ['_text_utils', '_app_select', 'ensure_online_connection', '_online_values']),
          15_000
        );
        const left = forcedFromOutput(check.output, 'Forced variables left on the PLC');
        if (left && left.length) forcedNote = ` Still forced on the PLC (not released): ${left.join(', ')}.`;
      } catch (err) {
        serverLog.debug(`forced check before shutdown failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      let outcome;
      try {
        outcome = await launcher.shutdown(args.unsaved ?? 'refuse');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text' as const, text: `Shutdown failed: ${msg}` }], isError: true };
      }
      if (!outcome.closed && outcome.pending === 'save') {
        return {
          content: [{ type: 'text' as const, text: `Not closed yet: ${outcome.note} Do not call shutdown_codesys again; get_codesys_status shows when saving has ended and how.${forcedNote}` }],
          isError: false,
        };
      }
      if (!outcome.closed && outcome.loggedIn && outcome.loggedIn.length) {
        return {
          content: [{ type: 'text' as const, text: `Refused: ${outcome.note} Call disconnect_from_device first (closing a project while logged in asks to log out in a dialog), then shutdown_codesys again.${forcedNote}` }],
          isError: true,
        };
      }
      if (!outcome.closed) {
        const how = outcome.checked
          ? `Refused: unsaved changes in ${outcome.unsaved.join(', ')}. Nothing was closed. ` +
            "Call again with unsaved: 'save' (save, then close) or 'discard' (close without saving)."
          : `Refused: ${outcome.note} Call again with unsaved: 'discard' to close it anyway (unsaved changes are lost).`;
        return { content: [{ type: 'text' as const, text: outcome.note.startsWith('Saving failed') ? `Refused: ${outcome.note}` : how }], isError: true };
      }
      // CODESYS is gone: route later calls to the fallback.
      executor.swapNow(fallbackExecutor(NOT_LAUNCHED));
      executionMode = fallbackState();
      // Lazy mode: the next tool call that needs CODESYS starts it again
      // (persistent), instead of spawning headless instances.
      if (config.lazyLaunch) executor.setLazyStarter(startPersistentInBackground);
      return {
        content: [{ type: 'text' as const, text: `CODESYS shut down successfully.${outcome.note ? ' ' + outcome.note : ''}${forcedNote}` }],
        isError: false,
      };
    }
  );

  // Arbitrary code execution inside the IDE: opt-in only (--enable-eval).
  if (config.enableEval) {
    s.tool(
      'eval_python',
      "[DEV] Execute arbitrary IronPython 2.7 inside the live CODESYS scriptengine. The supplied code is forwarded to the watcher verbatim — anything `print`ed lands in the response, and the call returns success if SCRIPT_SUCCESS is printed before exit. Intended for ScriptEngine API audits, NOT routine use; do NOT invoke the IDE's 'Login' command (it hangs the IDE primary thread). Common imports already available: scriptengine, sys, os.",
      {
        code: z.string().describe("IronPython 2.7 source. Has access to module `scriptengine`. Must print `SCRIPT_SUCCESS` (literal) before sys.exit(0) for the tool to report success."),
        timeoutMs: z.number().int().positive().optional().describe("Timeout in ms (default 30000)."),
      },
      async (args: { code: string; timeoutMs?: number }) => {
        const result = await executor.executeScript(args.code, args.timeoutMs ?? 30_000);
        const success = result.success && result.output.includes('SCRIPT_SUCCESS');
        return {
          content: [{
            type: 'text' as const,
            text: success
              ? result.output
              : `eval_python failed.\n--- output ---\n${result.output}${result.error ? '\n--- error ---\n' + result.error : ''}`,
          }],
          isError: !success,
        };
      }
    );
  }

  s.tool(
    'get_codesys_status',
    'Get the current status of the CODESYS instance (state, PID, mode, open modal dialog, online policy).',
    { readOnlyHint: true },
    async () => {
      const status = launcher ? launcher.getStatus() : {
        state: 'stopped',
        pid: null,
        sessionId: null,
        ipcDir: null,
        startedAt: null,
        lastError: null,
      };
      const text = [
        `Server: codesys-mcp ${SERVER_VERSION}`,
        `State: ${status.state}`,
        `Mode: ${executionMode}`,
        executor.isLazyPending() ? 'Lazy launch: armed (CODESYS starts on the first tool call that needs it)' : null,
        `PID: ${status.pid ?? 'N/A'}`,
        `Session: ${status.sessionId ?? 'N/A'}`,
        `Started: ${status.startedAt ? new Date(status.startedAt).toISOString() : 'N/A'}`,
        deviceCredentialStatus(),
        `Online policy: ${gate.policy}; trusted targets: ${gate.trustedTargets.map(formatTrustedTarget).join(', ') || 'none'}; client prompt on confirm_online_action: ${config.clientPrompt ? 'on' : 'off'}`,
        unfinishedNote(auditFiles),
        runningNote(),
        status.lastError ? `Last Error: ${status.lastError}` : null,
        launcher && status.pid !== null ? `Dialog: ${(await launcher.findDialog()) ?? 'none'}` : null,
      ].filter(Boolean).join('\n');
      return {
        content: [{ type: 'text' as const, text }],
        isError: false,
      };
    }
  );

  // ─── Project Tools ───────────────────────────────────────────────────

  const zUnsaved = z.enum(['save', 'discard']).optional().describe(
    "Only when the open project has unsaved changes: 'save' saves it first, 'discard' closes it without saving. Without it the call is refused."
  );
  const PROJECT_SWITCH_HELPERS = ['_text_utils', 'ensure_project_open', '_app_select', 'ensure_online_connection', '_project_switch'];

  s.tool(
    'open_project',
    'Opens a project file. Closes another open project first, unless it has unsaved changes (see unsaved) or is logged in to a PLC.',
    {
      filePath: z.string().describe("Path to the project file (e.g., 'C:/Projects/MyPLC.project')."),
      unsaved: zUnsaved,
    },
    async (args: { filePath: string; unsaved?: 'save' | 'discard' }) => {
      const escaped = resolvePath(args.filePath, workspaceDir);
      const script = scriptManager.prepareScriptWithHelpers(
        'open_project', { PROJECT_FILE_PATH: escaped, UNSAVED: args.unsaved ?? '' }, PROJECT_SWITCH_HELPERS
      );
      const result = await executor.executeScript(script, 120_000);
      if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return textResponse(projectSwitchError(result), true);
      const parsed = parseResultJson<{ opened: string; previous: string | null; released?: string; already: boolean }>(result.output);
      if (!parsed.ok) return unreadableResponse(parsed.error, true);
      const r = parsed.data;
      if (r.already) return textResponse(`Project already open: ${r.opened}`, false);
      const prev = r.previous
        ? ` Closed ${r.previous}${r.released === 'saved' ? ' (saved first)' : r.released === 'discarded' ? ' (unsaved changes discarded)' : ''}.`
        : '';
      return textResponse(`Project opened: ${r.opened}.${prev}`, false);
    }
  );

  s.tool(
    'close_project',
    'Closes the open project (projectFilePath must name it). Refused with unsaved changes (see unsaved) or a PLC login.',
    {
      projectFilePath: z.string().describe('Path of the open project.'),
      unsaved: zUnsaved,
    },
    async (args: { projectFilePath: string; unsaved?: 'save' | 'discard' }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const script = scriptManager.prepareScriptWithHelpers(
        'close_project', { PROJECT_FILE_PATH: escaped, UNSAVED: args.unsaved ?? '' }, PROJECT_SWITCH_HELPERS
      );
      const result = await executor.executeScript(script, 60_000);
      if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return textResponse(projectSwitchError(result), true);
      const parsed = parseResultJson<{ closed: string; released: string }>(result.output);
      if (!parsed.ok) return unreadableResponse(parsed.error, true);
      const r = parsed.data;
      return textResponse(`Project closed: ${r.closed}${r.released === 'saved' ? ' (saved first)' : r.released === 'discarded' ? ' (unsaved changes discarded)' : ''}.`, false);
    }
  );

  /** The SCRIPT_ERROR line of open_project / close_project, without the internal prefixes. */
  function projectSwitchError(result: IpcResult): string {
    const m = result.output.match(/SCRIPT_ERROR: (.*)/);
    return m ? m[1].replace(/^(PROJECT_UNSAVED|PROJECT_LOGGED_IN|PROJECT_MISMATCH): /, '') : failureResponse(result).content[0].text;
  }

  s.tool(
    'create_project',
    "Create a project. With device {type,id,version?} (list_device_repository): empty project + device, application, MainTask, PLC_PRG. Else copies a template.",
    {
      filePath: z.string().describe("Path where the new project file should be created."),
      templatePath: z.string().optional().describe("Optional path to a .project file to copy as the template. Use when you have a known-good reference project on disk."),
      templateName: z.string().optional().describe("Optional name of a template registered with CODESYS (as seen in File > New Project > Standard Project from Template). Resolved via ScriptEngine; use list_project_templates to discover names."),
      device: z.object({
        type: z.number().int().describe("Device type from list_device_repository, e.g. 4096."),
        id: z.string().trim().min(1).describe("Device id string, e.g. '0000 0004' (CODESYS Control Win V3 x64)."),
        version: z.string().trim().min(1).optional().describe("Exact version; omitted = newest installed version."),
        name: z.string().optional().describe("Device node name, default 'Device'."),
      }).optional().describe(
        "Build the project without a template: empty project + this root device (CODESYS adds Plc Logic/Application/Library Manager). " +
        "Refuses an existing target file; on failure the half-made project is closed and deleted and the failed step is named."
      ),
      mainTask: z.boolean().optional().describe("With device: create Task Configuration + cyclic MainTask (default true)."),
      cycleMs: z.number().int().positive().optional().describe("With device: MainTask cycle time in ms (default 20)."),
      plcPrg: z.boolean().optional().describe("With device: create PLC_PRG (ST program), assigned to MainTask (default true)."),
      standardLibrary: z.boolean().optional().describe("With device: add the 'Standard, * (System)' library placeholder like the Standard template (default true)."),
    },
    async (args: {
      filePath: string; templatePath?: string; templateName?: string; device?: DeviceSpec;
      mainTask?: boolean; cycleMs?: number; plcPrg?: boolean; standardLibrary?: boolean;
    }) => {
      const absPath = path.normalize(
        path.isAbsolute(args.filePath) ? args.filePath : path.join(workspaceDir, args.filePath)
      );

      const deviceOnly = ['mainTask', 'cycleMs', 'plcPrg', 'standardLibrary'] as const;
      if (!args.device) {
        const misplaced = deviceOnly.filter((k) => args[k] !== undefined);
        if (misplaced.length) {
          return { content: [{ type: 'text' as const, text: `${misplaced.join(', ')} only apply together with device.` }], isError: true };
        }
      } else {
        if (args.templatePath || args.templateName) {
          return { content: [{ type: 'text' as const, text: 'device cannot be combined with templatePath or templateName.' }], isError: true };
        }
        const mapped = deviceProjectParams({ ...args, device: args.device });
        if (mapped.error || !mapped.params) {
          return { content: [{ type: 'text' as const, text: `create_project: ${mapped.error}` }], isError: true };
        }
        const script = scriptManager.prepareScriptWithHelpers(
          'create_project_device', { PROJECT_FILE_PATH: absPath, ...mapped.params }, ['_text_utils']
        );
        const result = await executor.executeScript(script, 120_000);
        const success = result.success && result.output.includes('SCRIPT_SUCCESS');
        if (!success) {
          const reason = result.output.match(/SCRIPT_ERROR: (.+)$/m)?.[1];
          return {
            content: [{ type: 'text' as const, text: reason ?? `create_project failed. Output:\n${result.output}${result.error ? '\nError: ' + result.error : ''}` }],
            isError: true,
          };
        }
        const parsed = parseResultJson<DeviceProjectResult>(result.output);
        if (!parsed.ok) return unreadableResponse(`${parsed.error} (the project ${absPath} may have been created)`, true);
        return { content: [{ type: 'text' as const, text: formatDeviceProjectResult(parsed.data) }], isError: false };
      }

      // templateName takes precedence over templatePath (more specific intent).
      // If neither is provided, fall back to the bundled Standard.project copy.
      let mode: 'name' | 'path';
      let templatePath = '';
      let templateName = '';

      if (args.templateName && args.templateName.trim().length > 0) {
        mode = 'name';
        templateName = args.templateName.trim();
      } else if (args.templatePath && args.templatePath.trim().length > 0) {
        mode = 'path';
        templatePath = path.normalize(
          path.isAbsolute(args.templatePath) ? args.templatePath : path.join(workspaceDir, args.templatePath)
        );
        if (!(await fileExists(templatePath))) {
          return {
            content: [{ type: 'text' as const, text: `Template Error: templatePath does not exist: ${templatePath}` }],
            isError: true,
          };
        }
      } else {
        // Default: bundled Standard.project, same lookup chain as before.
        mode = 'path';
        try {
          const baseDir = path.dirname(path.dirname(config.codesysPath));
          templatePath = path.normalize(path.join(baseDir, 'Templates', 'Standard.project'));
          if (!(await fileExists(templatePath))) {
            const programData = process.env.ALLUSERSPROFILE || process.env.ProgramData || 'C:\\ProgramData';
            const pd1 = path.normalize(path.join(programData, 'CODESYS', 'CODESYS', config.profileName, 'Templates', 'Standard.project'));
            if (await fileExists(pd1)) {
              templatePath = pd1;
            } else {
              const pd2 = path.normalize(path.join(programData, 'CODESYS', 'Templates', 'Standard.project'));
              if (await fileExists(pd2)) {
                templatePath = pd2;
              } else {
                throw new Error('Standard template project file not found. Pass templatePath or templateName explicitly.');
              }
            }
          }
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          return {
            content: [{ type: 'text' as const, text: `Template Error: ${msg}` }],
            isError: true,
          };
        }
      }

      const script = scriptManager.prepareScript('create_project', {
        TEMPLATE_MODE: mode,
        PROJECT_FILE_PATH: absPath,
        TEMPLATE_PROJECT_PATH: templatePath,
        TEMPLATE_NAME: templateName,
      });
      const result = await executor.executeScript(script);
      const sourceDesc = mode === 'name' ? `template '${templateName}'` : `template file ${templatePath}`;
      return formatToolResponse(result, `Project created from ${sourceDesc}: ${absPath}`);
    }
  );

  s.tool(
    'list_project_templates',
    "List project templates known to this CODESYS install. Combines (1) templates registered via CODESYS's Template Manager — what File > New Project > Standard Project from Template shows — and (2) a filesystem scan of well-known template locations under %ProgramData%/CODESYS. Returns {name, path, source} per template; pass `name` to create_project(templateName=...) or `path` to create_project(templatePath=...).",
    {
      extraTemplateDir: z.string().optional().describe("Optional additional directory to scan for .project / .projecttemplate files."),
    },
    async (args: { extraTemplateDir?: string }) => {
      const script = scriptManager.prepareScriptWithHelpers(
        'list_project_templates',
        { EXTRA_TEMPLATE_DIR: args.extraTemplateDir ?? '' },
        ['_text_utils']
      );
      const result = await executor.executeScript(script, 60_000);
      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) return failureResponse(result);
      const parsed = parseResultJson<{
        templates: Array<{ name: string | null; path: string | null; source: string }>;
        count: number;
        api_attempts: string[];
        filesystem_hits: number;
      }>(result.output);
      if (!parsed.ok) return unreadableResponse(parsed.error, false);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(parsed.data, null, 2) }],
        isError: false,
      };
    }
  );

  s.tool(
    'save_project',
    'Saves the currently open CODESYS project.',
    {
      projectFilePath: z.string().describe("Path to the project file to ensure is open before saving."),
    },
    async (args: { projectFilePath: string }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const script = scriptManager.prepareScriptWithHelpers(
        'save_project', { PROJECT_FILE_PATH: escaped }, ['_text_utils', 'ensure_project_open']
      );
      const result = await executor.executeScript(script);
      return formatToolResponse(result, `Project saved: ${args.projectFilePath}`);
    }
  );

  // ─── POU Tools ───────────────────────────────────────────────────────

  s.tool(
    'create_pou',
    'Creates a new Program, Function Block, or Function POU within the specified CODESYS project.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      name: z.string().min(1).describe("Name for the new POU (must be a valid IEC identifier)."),
      type: z.enum(['Program', 'FunctionBlock', 'Function']).describe("Type of POU."),
      language: z.enum(['ST', 'LD', 'FBD', 'SFC', 'IL', 'CFC']).describe("Implementation language. Only ST bodies can be written by the code tools; a Function cannot be SFC."),
      parentPath: z.string().min(1).describe("Relative path under project root or application (e.g., 'Application')."),
    },
    async (args: { projectFilePath: string; name: string; type: 'Program' | 'FunctionBlock' | 'Function'; language: 'ST' | 'LD' | 'FBD' | 'SFC' | 'IL' | 'CFC'; parentPath: string }) => {
      const escProjPath = resolvePath(args.projectFilePath, workspaceDir);
      const sanParentPath = sanitizePouPath(args.parentPath);
      const script = scriptManager.prepareScriptWithHelpers(
        'create_pou',
        {
          PROJECT_FILE_PATH: escProjPath,
          POU_NAME: args.name.trim(),
          POU_TYPE_STR: args.type,
          IMPL_LANGUAGE_STR: args.language,
          PARENT_PATH: sanParentPath,
        },
        ['_text_utils', 'ensure_project_open', 'find_object_by_path']
      );
      const result = await executor.executeScript(script);
      return formatToolResponse(
        result,
        `POU '${args.name}' created in '${sanParentPath}' of ${args.projectFilePath}. Project saved.`
      );
    }
  );

  s.tool(
    'set_pou_code',
    'Sets the declaration and/or implementation code for a specific POU, Method, or Property. Omit (or pass empty string for) a section to leave it unchanged.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      pouPath: z.string().min(1).describe("Full relative path to the target object (e.g., 'Application/MyPOU')."),
      declarationCode: z.string().optional().describe("Code for the declaration part (VAR...END_VAR). If omitted or empty, not changed."),
      implementationCode: z.string().optional().describe("Code for the implementation logic. If omitted or empty, not changed."),
    },
    async (args: { projectFilePath: string; pouPath: string; declarationCode?: string; implementationCode?: string }) => {
      // Treat empty string the same as omitted - the previous code silently
      // overwrote the section with an empty string, which was surprising and
      // caused data loss. To explicitly clear a section, pass a single-line
      // placeholder like a comment.
      const declProvided = args.declarationCode !== undefined && args.declarationCode !== '';
      const implProvided = args.implementationCode !== undefined && args.implementationCode !== '';
      if (!declProvided && !implProvided) {
        return {
          content: [{ type: 'text' as const, text: 'Error: At least one of declarationCode or implementationCode must be provided (and non-empty).' }],
          isError: true,
        };
      }
      const escProjPath = resolvePath(args.projectFilePath, workspaceDir);
      const sanPouPath = sanitizePouPath(args.pouPath);
      const script = scriptManager.prepareScriptWithHelpers(
        'set_pou_code',
        {
          PROJECT_FILE_PATH: escProjPath,
          POU_FULL_PATH: sanPouPath,
          DECLARATION_CONTENT: args.declarationCode ?? '',
          IMPLEMENTATION_CONTENT: args.implementationCode ?? '',
          UPDATE_DECL: declProvided ? '1' : '0',
          UPDATE_IMPL: implProvided ? '1' : '0',
        },
        ['_text_utils', 'ensure_project_open', 'find_object_by_path']
      );
      const result = await executor.executeScript(script);
      return formatToolResponse(
        result,
        `Code set for '${sanPouPath}' in ${args.projectFilePath}. Project saved.`
      );
    }
  );

  s.tool(
    'get_pou_code',
    'Read the declaration/implementation of one POU, Method, Property, DUT or GVL; optional line range and children (methods, properties, actions).',
    {
      projectFilePath: z.string().describe("Path to the project file (must be the open project)."),
      pouPath: z.string().min(1).describe("Path of the object, e.g. 'Application/FB_Pump', 'Application/FB_Pump/Start', 'Application/FB_Pump/Prop/Get'."),
      section: z.enum(['declaration', 'implementation', 'both']).optional().describe("Which section(s) to return (default both)."),
      startLine: z.number().int().positive().optional().describe("First line to return, 1-based, per section."),
      endLine: z.number().int().positive().optional().describe("Last line to return (clamped to the section length)."),
      includeChildren: z.boolean().optional().describe("Also return methods, property accessors and actions below the object (default false)."),
      lineNumbers: z.boolean().optional().describe("Prefix lines with 'N| ' (default true). The prefix is not part of the code: never copy it into replace_in_pou."),
    },
    async (args: { projectFilePath: string; pouPath: string; section?: 'declaration' | 'implementation' | 'both'; startLine?: number; endLine?: number; includeChildren?: boolean; lineNumbers?: boolean }) => {
      if (args.startLine && args.endLine && args.endLine < args.startLine) {
        return { content: [{ type: 'text' as const, text: 'Error: endLine is before startLine.' }], isError: true };
      }
      const script = scriptManager.prepareScriptWithHelpers(
        'read_pou_text',
        {
          PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir),
          POU_FULL_PATH: sanitizePouPath(args.pouPath),
          INCLUDE_CHILDREN: args.includeChildren ? '1' : '0',
        },
        ['_text_utils', 'require_project_open', 'find_object_by_path', '_pou_text_utils']
      );
      const result = await executor.executeScript(script);
      if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return failureResponse(result);
      const parsed = parseResultJson<PouTextResult>(result.output);
      if (!parsed.ok) return { content: [{ type: 'text' as const, text: `${unreadableResultText(parsed.error, false)}` }], isError: true };
      const text = formatPouCode(parsed.data, {
        section: args.section ?? 'both',
        startLine: args.startLine,
        endLine: args.endLine,
        lineNumbers: args.lineNumbers ?? true,
      });
      return { content: [{ type: 'text' as const, text }], isError: false };
    }
  );

  s.tool(
    'replace_in_pou',
    'Replace exact text in the declaration or implementation of a POU/Method/Property/DUT/GVL. Each oldText must match once unless replaceAll.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      pouPath: z.string().min(1).describe("Path of the object, e.g. 'Application/FB_Pump/Start'."),
      section: z.enum(['declaration', 'implementation']).optional().describe("Section to edit. Omitted: each oldText must be unique across both sections."),
      edits: z.array(z.object({
        oldText: z.string().describe("Exact text to replace, including indentation; line endings are normalised. Empty only to fill an empty section."),
        newText: z.string().describe("Replacement; empty string deletes oldText."),
        replaceAll: z.boolean().optional().describe("Replace every occurrence instead of requiring exactly one."),
      })).min(1).max(50).describe("Applied in order, each on the result of the previous one. All-or-nothing: if one fails, nothing is written."),
      dryRun: z.boolean().optional().describe("Show the diff without writing (default false)."),
    },
    async (args: { projectFilePath: string; pouPath: string; section?: SectionName; edits: PouEdit[]; dryRun?: boolean }) => {
      const projPath = resolvePath(args.projectFilePath, workspaceDir);
      const pouPath = sanitizePouPath(args.pouPath);
      const readScript = scriptManager.prepareScriptWithHelpers(
        'read_pou_text',
        { PROJECT_FILE_PATH: projPath, POU_FULL_PATH: pouPath, INCLUDE_CHILDREN: '0' },
        ['_text_utils', 'ensure_project_open', 'find_object_by_path', '_pou_text_utils']
      );
      const read = await executor.executeScript(readScript);
      if (!(read.success && read.output.includes('SCRIPT_SUCCESS'))) return failureResponse(read);
      const parsed = parseResultJson<PouTextResult>(read.output);
      if (!parsed.ok) return { content: [{ type: 'text' as const, text: `Could not parse the read result: ${parsed.error}` }], isError: true };
      const cur = parsed.data;

      const applied = applyEdits(
        { declaration: cur.declaration?.text ?? null, implementation: cur.implementation?.text ?? null },
        args.edits,
        args.section
      );
      if (!applied.ok) return { content: [{ type: 'text' as const, text: `Error in ${pouPath}: ${applied.error} Nothing written.` }], isError: true };

      const changed = (Object.keys(applied.texts) as SectionName[]);
      const diffs: Partial<Record<SectionName, string>> = {};
      for (const n of changed) diffs[n] = unifiedDiff(cur[n]!.text, applied.texts[n]!);
      if (changed.length === 0) {
        return { content: [{ type: 'text' as const, text: `No change in ${pouPath}: the edits produce the same text. Nothing written.` }], isError: false };
      }
      if (args.dryRun) {
        return { content: [{ type: 'text' as const, text: formatReplaceResult(pouPath, applied.changes, diffs, true, false) }], isError: false };
      }

      const sections: Record<string, { text: string; expectedHash: string }> = {};
      for (const n of changed) sections[n] = { text: applied.texts[n]!, expectedHash: cur[n]!.hash };
      const writeScript = scriptManager.prepareScriptWithHelpers(
        'write_pou_text',
        { PROJECT_FILE_PATH: projPath, PAYLOAD_B64: encodePayload({ path: pouPath, sections }) },
        ['_text_utils', 'ensure_project_open', 'find_object_by_path', '_pou_text_utils']
      );
      const write = await executor.executeScript(writeScript);
      if (!(write.success && write.output.includes('SCRIPT_SUCCESS'))) return failureResponse(write);
      const wr = parseResultJson<{ written: string[]; saved: boolean }>(write.output);
      if (!wr.ok) return unreadableResponse(wr.error, true);
      const saved = wr.data.saved;
      return { content: [{ type: 'text' as const, text: formatReplaceResult(pouPath, applied.changes, diffs, false, saved) }], isError: false };
    }
  );

  s.tool(
    'create_or_replace_pou',
    'Create or replace an ST POU with its methods, properties and actions in one call. Children not listed are kept unless removeMissingChildren.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      parentPath: z.string().min(1).describe("Application or folder that holds the POU, e.g. 'Application' or 'Application/Pumps'."),
      name: z.string().min(1).describe("POU name; must match the declaration header."),
      type: z.enum(['Program', 'FunctionBlock', 'Function']).describe("POU type; the declaration must start with PROGRAM / FUNCTION_BLOCK / FUNCTION. A different type than the existing POU re-creates it (with warnings)."),
      declaration: z.string().min(1).describe("Full declaration incl. header (e.g. 'FUNCTION_BLOCK FB_X EXTENDS FB_Base', 'FUNCTION F : INT') and VAR blocks."),
      implementation: z.string().optional().describe("ST body. Omitted = keep the existing body (empty on create); '' clears it."),
      children: z.array(z.object({
        kind: z.enum(['Method', 'Property', 'Action']),
        name: z.string().min(1),
        declaration: z.string().optional().describe("Method: 'METHOD M : BOOL' + VAR blocks. Property: 'PROPERTY P : INT' (type taken from here). Not for actions."),
        implementation: z.string().optional().describe("Method / action body. Omitted = keep existing."),
        get: z.union([z.object({ declaration: z.string().optional(), implementation: z.string().optional() }), z.literal(false)]).optional()
          .describe("Property getter texts; false removes the getter; omitted keeps it / CODESYS default."),
        set: z.union([z.object({ declaration: z.string().optional(), implementation: z.string().optional() }), z.literal(false)]).optional()
          .describe("Property setter texts; false removes the setter (read-only property)."),
      })).max(100).optional().describe("Methods, properties and actions to create or overwrite."),
      mode: z.enum(['create', 'replace', 'upsert']).optional().describe("create: fail if it exists; replace: fail if missing; upsert (default): either."),
      removeMissingChildren: z.boolean().optional().describe("Delete existing methods/properties/actions not listed in children (default false)."),
      dryRun: z.boolean().optional().describe("Show the plan and warnings without changing anything (default false)."),
    },
    async (args: {
      projectFilePath: string; parentPath: string; name: string; type: 'Program' | 'FunctionBlock' | 'Function';
      declaration: string; implementation?: string; children?: ComposePayload['children'];
      mode?: 'create' | 'replace' | 'upsert'; removeMissingChildren?: boolean; dryRun?: boolean;
    }) => {
      const payload: ComposePayload = {
        parentPath: sanitizePouPath(args.parentPath),
        name: args.name.trim(),
        type: args.type,
        declaration: args.declaration,
        implementation: args.implementation,
        children: (args.children ?? []).map((c) => ({ ...c, name: c.name.trim() })),
        mode: args.mode ?? 'upsert',
        removeMissingChildren: args.removeMissingChildren ?? false,
        dryRun: args.dryRun ?? false,
      };
      const invalid = validateCompose(payload);
      if (invalid) return { content: [{ type: 'text' as const, text: `Error: ${invalid} Nothing changed.` }], isError: true };
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const script = scriptManager.prepareScriptWithHelpers(
        'compose_pou',
        { PROJECT_FILE_PATH: escaped, PAYLOAD_B64: encodePayload(payload) },
        ['_text_utils', 'ensure_project_open', 'find_object_by_path', '_pou_text_utils', '_task_utils', '_backup_utils']
      );
      const result = await executor.executeScript(script);
      if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return failureResponse(result);
      const parsed = parseResultJson<ComposeResult>(result.output);
      if (!parsed.ok) return unreadableResponse(parsed.error, !args.dryRun);
      let text = formatComposeResult(parsed.data);
      if (!parsed.data.dryRun) {
        const summary = await readMessagesSettled(escaped);
        text += `\n\n${formatObjectCheck(filterByObject(summary, parsed.data.pouPath), parsed.data.pouPath)}`;
      }
      return { content: [{ type: 'text' as const, text }], isError: false };
    }
  );

  s.tool(
    'browse_project',
    'Show the project tree or a subtree, optionally with methods/properties/actions, or find objects by glob pattern (e.g. **/FB_*).',
    {
      projectFilePath: z.string().describe("Path to the project file (must be the open project)."),
      rootPath: z.string().optional().describe("Subtree to show, e.g. 'Device/Plc Logic/Application'. Default: project root."),
      maxDepth: z.number().int().min(1).max(30).optional().describe("Levels below rootPath (default 10)."),
      includeMembers: z.boolean().optional().describe("Also list methods, properties (with Get/Set) and actions of POUs (default false)."),
      glob: z.string().optional().describe("Only paths (relative to rootPath) matching this: '*' within a level, '**' any depth, case-insensitive. E.g. '**/FB_*', '**/GVL*'."),
      maxResults: z.number().int().min(1).max(5000).optional().describe("Lines to return (default 500)."),
    },
    async (args: { projectFilePath: string; rootPath?: string; maxDepth?: number; includeMembers?: boolean; glob?: string; maxResults?: number }) => {
      const script = scriptManager.prepareScriptWithHelpers(
        'browse_project',
        {
          PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir),
          ROOT_PATH: args.rootPath ? sanitizePouPath(args.rootPath) : '',
          MAX_DEPTH: String(args.maxDepth ?? 10),
          INCLUDE_MEMBERS: args.includeMembers ? '1' : '0',
        },
        ['_text_utils', 'require_project_open', 'find_object_by_path', '_pou_text_utils']
      );
      const result = await executor.executeScript(script);
      if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return failureResponse(result);
      const parsed = parseResultJson<{ root: string; nodes: BrowseNode[] }>(result.output);
      if (!parsed.ok) return { content: [{ type: 'text' as const, text: `${unreadableResultText(parsed.error, false)}` }], isError: true };
      const text = formatBrowse(parsed.data.root, parsed.data.nodes, { glob: args.glob, maxResults: args.maxResults ?? 500, includeMembers: args.includeMembers });
      return { content: [{ type: 'text' as const, text }], isError: false };
    }
  );

  s.tool(
    'create_property',
    'Creates a new Property within a specific Function Block POU.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      parentPouPath: z.string().describe("Relative path to the parent Function Block POU (e.g., 'Application/MyFB')."),
      propertyName: z.string().describe("Name for the new property (must be a valid IEC identifier)."),
      propertyType: z.string().describe("Data type of the property (e.g., 'BOOL', 'INT', 'MyDUT')."),
    },
    async (args: { projectFilePath: string; parentPouPath: string; propertyName: string; propertyType: string }) => {
      const escProjPath = resolvePath(args.projectFilePath, workspaceDir);
      const sanParentPath = sanitizePouPath(args.parentPouPath);
      const script = scriptManager.prepareScriptWithHelpers(
        'create_property',
        {
          PROJECT_FILE_PATH: escProjPath,
          PARENT_POU_FULL_PATH: sanParentPath,
          PROPERTY_NAME: args.propertyName.trim(),
          PROPERTY_TYPE: args.propertyType.trim(),
        },
        ['_text_utils', 'ensure_project_open', 'find_object_by_path']
      );
      const result = await executor.executeScript(script);
      return formatToolResponse(
        result,
        `Property '${args.propertyName}' created under '${sanParentPath}' in ${args.projectFilePath}. Project saved.`
      );
    }
  );

  s.tool(
    'create_method',
    'Creates a new Method within a specific Function Block POU.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      parentPouPath: z.string().describe("Relative path to the parent Function Block POU (e.g., 'Application/MyFB')."),
      methodName: z.string().describe("Name of the new method (must be a valid IEC identifier)."),
      returnType: z.string().optional().describe("Return type (e.g., 'BOOL', 'INT'). Leave empty or omit for no return value."),
    },
    async (args: { projectFilePath: string; parentPouPath: string; methodName: string; returnType?: string }) => {
      const escProjPath = resolvePath(args.projectFilePath, workspaceDir);
      const sanParentPath = sanitizePouPath(args.parentPouPath);
      const script = scriptManager.prepareScriptWithHelpers(
        'create_method',
        {
          PROJECT_FILE_PATH: escProjPath,
          PARENT_POU_FULL_PATH: sanParentPath,
          METHOD_NAME: args.methodName.trim(),
          RETURN_TYPE: (args.returnType ?? '').trim(),
        },
        ['_text_utils', 'ensure_project_open', 'find_object_by_path']
      );
      const result = await executor.executeScript(script);
      return formatToolResponse(
        result,
        `Method '${args.methodName}' created under '${sanParentPath}' in ${args.projectFilePath}. Project saved.`
      );
    }
  );

  /**
   * Re-read the message store in separate IPC calls until two consecutive
   * reads agree (the background precompiler posts only while the IDE is
   * idle). Only re-reads are compared with each other, so at least two idle
   * gaps always pass. Used by compile_project, get_compile_messages and the
   * check after create_or_replace_pou.
   */
  async function readMessagesSettled(escapedProjectPath: string, initial?: CompileSummary): Promise<CompileSummary> {
    const readScript = scriptManager.prepareScriptWithHelpers(
      'get_compile_messages', { PROJECT_FILE_PATH: escapedProjectPath }, ['_text_utils', 'ensure_project_open', '_app_select', '_message_store']
    );
    const signature = (x: CompileSummary) => `${x.errors.length}/${x.warnings.length}/${x.messages.length}`;
    let summary: CompileSummary = initial ?? { parsed: false, reliable: false, messages: [], errors: [], warnings: [] };
    let prevSig: string | null = null;
    let settled = false;
    let waitedMs = 0;
    for (let i = 0; i < COMPILE_SETTLE_MAX_READS; i++) {
      await new Promise((r) => setTimeout(r, COMPILE_SETTLE_INTERVAL_MS));
      waitedMs += COMPILE_SETTLE_INTERVAL_MS;
      const reread = await executor.executeScript(readScript);
      if (!(reread.success && reread.output.includes('SCRIPT_SUCCESS'))) break;
      const next = parseCompileOutput(reread.output);
      if (!next.parsed) break;
      summary = next;
      const sig = signature(next);
      if (sig === prevSig) {
        settled = true;
        break;
      }
      prevSig = sig;
    }
    if (summary.meta) {
      summary.meta.settled = settled;
      summary.meta.settle_ms = waitedMs;
    }
    return summary;
  }

  /** applicationName of the online tools and compile_project (0.24.0, E4). */
  const zApplicationName = z.string().optional().describe(
    "Only for a project with several applications: 'Device/App2' (device + application) or a unique application name. The IDE's active application is not changed."
  );
  const appName = (a: { applicationName?: string }) => (a.applicationName || '').trim();

  s.tool(
    'compile_project',
    'Compiles (Builds) the primary application within a CODESYS project. Returns structured compiler messages (errors, warnings) when available.',
    {
      projectFilePath: z.string().describe("Path to the project file containing the application to compile."),
      applicationName: zApplicationName,
    },
    async (args: { projectFilePath: string; applicationName?: string }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const script = scriptManager.prepareScriptWithHelpers(
        'compile_project', { PROJECT_FILE_PATH: escaped, APPLICATION_NAME: appName(args) }, ['_text_utils', 'ensure_project_open', '_app_select', '_message_store']
      );
      const result = await executor.executeScript(script, 120_000); // 120s timeout for compile

      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) {
        return {
          content: [{ type: 'text' as const, text: `Failed initiating compilation for ${args.projectFilePath}. Output:\n${result.output}` }],
          isError: true,
        };
      }

      // Syntax errors are posted by the background precompiler (Precompile
      // category) only while the IDE is idle, i.e. after the compile script
      // has returned: re-read until two consecutive reads agree.
      const summary = await readMessagesSettled(escaped, parseCompileOutput(result.output));

      const { text, isError } = formatCompileSummary(
        summary,
        `Compilation complete for ${args.projectFilePath}.`
      );
      return { content: [{ type: 'text' as const, text }], isError };
    }
  );

  s.tool(
    'get_compile_messages',
    "Read current compiler messages without a build: background-precompile syntax errors plus the last build's messages, optionally for one object.",
    {
      projectFilePath: z.string().describe("Path to the project file."),
      objectPath: z.string().optional().describe("Only messages of this object and its children, e.g. 'Application/FB_Pump' (path may be shortened)."),
      waitForPrecompile: z.boolean().optional().describe("Re-read until the background precompiler has settled (default true, takes 2-8 s). false = one immediate read."),
    },
    async (args: { projectFilePath: string; objectPath?: string; waitForPrecompile?: boolean }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      // One immediate read first: it surfaces script errors (project not open, ...).
      const script = scriptManager.prepareScriptWithHelpers(
        'get_compile_messages', { PROJECT_FILE_PATH: escaped }, ['_text_utils', 'ensure_project_open', '_app_select', '_message_store']
      );
      const result = await executor.executeScript(script);
      if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return failureResponse(result);
      let summary = parseCompileOutput(result.output);
      if (args.waitForPrecompile !== false && summary.parsed) summary = await readMessagesSettled(escaped, summary);
      const scoped = args.objectPath ? filterByObject(summary, sanitizePouPath(args.objectPath)) : summary;
      const header = args.objectPath
        ? `Messages for ${args.objectPath} (precompile + last build):`
        : `Messages of ${args.projectFilePath} (precompile + last build):`;
      const { text, isError } = formatCompileSummary(scoped, header);
      return { content: [{ type: 'text' as const, text }], isError };
    }
  );

  // ─── Project Structure Tools ──────────────────────────────────────────

  s.tool(
    'create_dut',
    'Creates a new Data Unit Type (DUT) - structure, enumeration, union, or alias - within the specified CODESYS project.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      name: z.string().min(1).describe("Name for the new DUT (must be a valid IEC identifier)."),
      dutType: z.enum(['Structure', 'Enumeration', 'Union', 'Alias']).describe("Type of DUT."),
      parentPath: z.string().min(1).describe("Relative path under project root or application (e.g., 'Application')."),
    },
    async (args: { projectFilePath: string; name: string; dutType: 'Structure' | 'Enumeration' | 'Union' | 'Alias'; parentPath: string }) => {
      const escProjPath = resolvePath(args.projectFilePath, workspaceDir);
      const sanParentPath = sanitizePouPath(args.parentPath);
      const script = scriptManager.prepareScriptWithHelpers(
        'create_dut',
        {
          PROJECT_FILE_PATH: escProjPath,
          DUT_NAME: args.name.trim(),
          DUT_TYPE_STR: args.dutType,
          PARENT_PATH: sanParentPath,
        },
        ['_text_utils', 'ensure_project_open', 'find_object_by_path']
      );
      const result = await executor.executeScript(script);
      return formatToolResponse(
        result,
        `DUT '${args.name}' (${args.dutType}) created in '${sanParentPath}' of ${args.projectFilePath}. Project saved.`
      );
    }
  );

  s.tool(
    'create_gvl',
    'Creates a new Global Variable List (GVL) within the specified CODESYS project.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      name: z.string().describe("Name for the new GVL (must be a valid IEC identifier)."),
      parentPath: z.string().describe("Relative path under project root or application (e.g., 'Application')."),
      declarationCode: z.string().optional().describe("Optional initial declaration code for the GVL (VAR_GLOBAL...END_VAR)."),
    },
    async (args: { projectFilePath: string; name: string; parentPath: string; declarationCode?: string }) => {
      const escProjPath = resolvePath(args.projectFilePath, workspaceDir);
      const sanParentPath = sanitizePouPath(args.parentPath);
      const script = scriptManager.prepareScriptWithHelpers(
        'create_gvl',
        {
          PROJECT_FILE_PATH: escProjPath,
          GVL_NAME: args.name.trim(),
          PARENT_PATH: sanParentPath,
          DECLARATION_CONTENT: args.declarationCode ?? '',
        },
        ['_text_utils', 'ensure_project_open', 'find_object_by_path']
      );
      const result = await executor.executeScript(script);
      return formatToolResponse(
        result,
        `GVL '${args.name}' created in '${sanParentPath}' of ${args.projectFilePath}. Project saved.`
      );
    }
  );

  s.tool(
    'create_folder',
    'Creates an organizational folder within the CODESYS project tree.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      folderName: z.string().describe("Name for the new folder."),
      parentPath: z.string().describe("Relative path under project root or application (e.g., 'Application')."),
    },
    async (args: { projectFilePath: string; folderName: string; parentPath: string }) => {
      const escProjPath = resolvePath(args.projectFilePath, workspaceDir);
      const sanParentPath = sanitizePouPath(args.parentPath);
      const script = scriptManager.prepareScriptWithHelpers(
        'create_folder',
        {
          PROJECT_FILE_PATH: escProjPath,
          FOLDER_NAME: args.folderName.trim(),
          PARENT_PATH: sanParentPath,
        },
        ['_text_utils', 'ensure_project_open', 'find_object_by_path']
      );
      const result = await executor.executeScript(script);
      return formatToolResponse(
        result,
        `Folder '${args.folderName}' created in '${sanParentPath}' of ${args.projectFilePath}. Project saved.`
      );
    }
  );

  // ─── Text List Tools ─────────────────────────────────────────────────

  const TEXTLIST_HELPERS_RO = ['_text_utils', 'require_project_open', 'find_object_by_path', '_textlist_utils'];
  const TEXTLIST_HELPERS_RW = ['_text_utils', 'ensure_project_open', 'find_object_by_path', '_textlist_utils'];

  s.tool(
    'list_textlists',
    'Lists the text lists in the open project (path, languages, row count). Read-only.',
    {
      projectFilePath: z.string().describe("Path to the project file (must be the currently-open project)."),
      parentPath: z.string().optional().describe("Optional subtree to search (e.g. 'Application'). Default: whole project."),
    },
    async (args: { projectFilePath: string; parentPath?: string }) => {
      const script = scriptManager.prepareScriptWithHelpers(
        'list_textlists',
        {
          PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir),
          PARENT_PATH: args.parentPath ? sanitizePouPath(args.parentPath) : '',
        },
        TEXTLIST_HELPERS_RO
      );
      const result = await executor.executeScript(script);
      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) return failureResponse(result);
      const parsed = parseResultJson<{ textlists: TextListSummary[] }>(result.output);
      if (!parsed.ok) {
        return { content: [{ type: 'text' as const, text: parsed.error }], isError: true };
      }
      return { content: [{ type: 'text' as const, text: formatTextListIndex(parsed.data.textlists) }], isError: false };
    }
  );

  s.tool(
    'get_textlist',
    'Reads a text list: languages and rows (id, default text, translations per language) as JSON. Read-only.',
    {
      projectFilePath: z.string().describe("Path to the project file (must be the currently-open project)."),
      path: z.string().min(1).describe("Text list path, e.g. 'Application/TL_Status'."),
    },
    async (args: { projectFilePath: string; path: string }) => {
      const script = scriptManager.prepareScriptWithHelpers(
        'get_textlist',
        {
          PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir),
          TEXTLIST_PATH: sanitizePouPath(args.path),
        },
        TEXTLIST_HELPERS_RO
      );
      const result = await executor.executeScript(script);
      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) return failureResponse(result);
      const parsed = parseResultJson<TextListContent>(result.output);
      if (!parsed.ok) {
        return { content: [{ type: 'text' as const, text: parsed.error }], isError: true };
      }
      return { content: [{ type: 'text' as const, text: formatTextList(parsed.data) }], isError: false };
    }
  );

  s.tool(
    'set_textlist',
    'Creates or updates a text list (rows, languages). merge adds missing rows; replace sets exact content. Saves project.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      path: z.string().min(1).describe("Text list path; parent must be the application or project root, e.g. 'Application/TL_Status'. Created if missing."),
      rows: z.array(z.object({
        id: z.string().min(1).describe("Row ID (for enum text lists: the numeric value as string)."),
        text: z.string().describe("Default text."),
        translations: z.record(z.string()).optional().describe("Translations keyed by language column name."),
      })).describe("Rows to apply."),
      languages: z.array(z.string().min(1)).optional().describe("Language columns to ensure. In replace mode, other columns are removed."),
      languageTemplate: z.string().optional().describe("Copy language columns from this text list path (merged with 'languages')."),
      mode: z.enum(['merge', 'replace']).optional().describe("merge (default): add missing rows, existing ones only change with overwriteTexts. replace: exact content, rows not listed are removed."),
      overwriteTexts: z.boolean().optional().describe("merge mode: overwrite differing texts/translations (default false = report as conflict)."),
      fillMissingTranslations: z.boolean().optional().describe("Fill empty translations with the default text (default false)."),
      dryRun: z.boolean().optional().describe("Report the planned changes without modifying or saving (default false)."),
    },
    async (args: {
      projectFilePath: string;
      path: string;
      rows: TextListRowInput[];
      languages?: string[];
      languageTemplate?: string;
      mode?: 'merge' | 'replace';
      overwriteTexts?: boolean;
      fillMissingTranslations?: boolean;
      dryRun?: boolean;
    }) => {
      const payload = encodeTextListPayload({
        rows: args.rows,
        languages: args.languages,
        languageTemplate: args.languageTemplate ? sanitizePouPath(args.languageTemplate) : undefined,
        mode: args.mode ?? 'merge',
        overwriteTexts: args.overwriteTexts ?? false,
        fillMissingTranslations: args.fillMissingTranslations ?? false,
        dryRun: args.dryRun ?? false,
      });
      const script = scriptManager.prepareScriptWithHelpers(
        'set_textlist',
        {
          PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir),
          TEXTLIST_PATH: sanitizePouPath(args.path),
          PAYLOAD_B64: payload,
        },
        TEXTLIST_HELPERS_RW
      );
      const result = await executor.executeScript(script, 120_000);
      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) return failureResponse(result);
      const parsed = parseResultJson<SetTextListResult>(result.output);
      if (!parsed.ok) return unreadableResponse(parsed.error, !args.dryRun);
      
      return { content: [{ type: 'text' as const, text: formatSetTextListResult(parsed.data) }], isError: false };
    }
  );

  // ─── Visualization Tools ─────────────────────────────────────────────

  const VISU_HELPERS_RO = ['_text_utils', 'require_project_open', 'find_object_by_path', '_visu_utils'];
  const VISU_HELPERS_RW = ['_text_utils', 'ensure_project_open', 'find_object_by_path', '_visu_utils'];
  const VISU_TEMPLATE_FILE = path.join(__dirname, 'scripts', 'assets', 'visu_templates.export');

  const zPropValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);
  const zProps = z.record(zPropValue).optional()
    .describe("Properties by editor path, e.g. {'Texts.Text': '%d', 'Text variables.Text variable': 'x.iVal', 'State variables.Invisible': 'n = 0'}. See list_visu_element_types.");
  const zShortcuts = {
    name: z.string().optional().describe("Element name (unique per visualization)."),
    x: z.number().int().optional(),
    y: z.number().int().optional(),
    width: z.number().int().optional(),
    height: z.number().int().optional(),
    text: z.string().optional().describe("Static text (Texts.Text), may contain a format like '%d', '%.1f', '%s', '%t[yyyy.MM.dd HH:mm]'."),
    fontSize: z.union([z.number().int().positive(), z.string().min(1)]).optional().describe("Font size in pt (Font variables.Size), or an expression such as 'GVL.iSize'."),
    url: z.string().optional().describe("WebBrowser: URL (Control variables.URL), a STRING expression: literal in single quotes ('http://...') or a variable."),
    show: z.union([z.boolean(), z.string().min(1)]).optional().describe("WebBrowser: Show (Control variables.Show), BOOL expression; added WebBrowsers default to TRUE."),
  };
  const zEvent = z.enum(['OnMouseClick', 'OnMouseDown', 'OnMouseUp', 'OnMouseMove', 'OnMouseEnter', 'OnMouseLeave', 'OnValueChanged', 'OnDialogClosed']);
  const zAction = z.object({
    event: zEvent.optional().describe("Default OnMouseClick."),
    type: z.enum(['ChangeShownVisualization', 'WriteVariable', 'ExecuteST']),
    visualization: z.string().optional().describe("ChangeShownVisualization: target visualization name."),
    visualizationExpression: z.string().optional().describe("ChangeShownVisualization: STRING expression that names the target at runtime (e.g. a frame parameter 'sBackVisu'), instead of 'visualization'."),
    variable: z.string().optional().describe("WriteVariable: variable (empty = text output variable)."),
    inputType: z.string().optional().describe("WriteVariable: 'Default' or a dialog, e.g. 'VisuDialogs.Numpad'."),
    min: z.union([z.string(), z.number()]).optional(),
    max: z.union([z.string(), z.number()]).optional(),
    dialogTitle: z.string().optional(),
    password: z.boolean().optional(),
    useTextOutputVariable: z.boolean().optional(),
    code: z.string().optional().describe("ExecuteST: ST code."),
  });
  const zFrame = z.object({
    references: z.array(z.string().min(1)).optional().describe("Referenced visualization names (in order)."),
    params: z.record(z.string()).optional().describe("Interface parameter -> expression, e.g. {'stItem': 'GVL.astRows[5]'}; 'VIS.param' with several references."),
  }).optional().describe("Frame elements only.");
  const zDryRun = z.boolean().optional().describe("Report the planned changes without modifying or saving (default false).");

  /** Run a prepared visu script, parse RESULT_JSON, format it. `changing`: the call may have changed the project. */
  const runVisu = async <T>(script: string, fmt: (data: T) => string, changing = false, timeoutMs = 120_000) => {
    const result = await executor.executeScript(script, timeoutMs);
    const success = result.success && result.output.includes('SCRIPT_SUCCESS');
    if (!success) return failureResponse(result);
    const parsed = parseResultJson<T>(result.output);
    if (!parsed.ok) return unreadableResponse(parsed.error, changing);
    return { content: [{ type: 'text' as const, text: fmt(parsed.data) }], isError: false };
  };
  const validationError = (err: unknown) => {
    if (err instanceof VisuValidationError) {
      return { content: [{ type: 'text' as const, text: `Invalid input (nothing changed):\n${err.message}` }], isError: true };
    }
    throw err;
  };
  /** Light interface syntax check before the script runs; null when valid. */
  const interfaceError = (decl: string | undefined) => {
    if (decl === undefined) return null;
    const check = validateInterfaceDeclaration(decl);
    return check.ok ? null : { content: [{ type: 'text' as const, text: `Invalid interface (nothing changed): ${check.error}` }], isError: true };
  };

  s.tool(
    'list_visualizations',
    'Lists the visualizations in the open project (path, element count, interface, start visualization). Read-only.',
    {
      projectFilePath: z.string().describe("Path to the project file (must be the currently-open project)."),
      parentPath: z.string().optional().describe("Optional subtree, e.g. 'Application'. Default: whole project."),
    },
    async (args: { projectFilePath: string; parentPath?: string }) => runVisu<{ visualizations: VisuSummary[]; start?: StartMap }>(
      scriptManager.prepareScriptWithHelpers('list_visualizations', { PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir), PARENT_PATH: args.parentPath ? sanitizePouPath(args.parentPath) : '' }, VISU_HELPERS_RO),
      (d) => formatVisuIndex(d.visualizations, d.start ?? {})
    )
  );

  s.tool(
    'set_start_visualization',
    'Set the start visualization of WebVisu and/or TargetVisu. Refuses visualizations with an interface. Saves project; download to take effect.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      visualization: z.string().min(1).describe("Visualization name, e.g. 'VIS_Main' (or its path if the name is ambiguous)."),
      targets: z.array(z.enum(['WebVisu', 'TargetVisu'])).min(1).optional().describe("Clients to change (default both)."),
      dryRun: zDryRun,
    },
    async (args: { projectFilePath: string; visualization: string; targets?: Array<'WebVisu' | 'TargetVisu'>; dryRun?: boolean }) =>
      runVisu<StartResult>(
        scriptManager.prepareScriptWithHelpers('set_start_visualization', {
          PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir),
          PAYLOAD_B64: encodeVisuPayload({
            visualization: args.visualization.trim(),
            targets: [...new Set(args.targets ?? ['WebVisu', 'TargetVisu'])],
            dryRun: args.dryRun ?? false,
          }),
        }, VISU_HELPERS_RW),
        formatStartResult,
        !args.dryRun
      )
  );

  s.tool(
    'get_visualization',
    'Reads a visualization: interface and elements (uid, type, position, non-default properties, frame params, input actions) as JSON.',
    {
      projectFilePath: z.string().describe("Path to the project file (must be the currently-open project)."),
      path: z.string().min(1).describe("Visualization path, e.g. 'Application/VIS_Main'."),
      includeDefaults: z.boolean().optional().describe("Also list properties that still have their default value (default false)."),
    },
    async (args: { projectFilePath: string; path: string; includeDefaults?: boolean }) => runVisu<RawVisualization>(
      scriptManager.prepareScriptWithHelpers('get_visualization', { PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir), VISU_PATH: sanitizePouPath(args.path) }, VISU_HELPERS_RO),
      (d) => formatVisualization(d, args.includeDefaults ?? false)
    )
  );

  s.tool(
    'create_visualization',
    'Creates a visualization, optionally with an interface (VAR_IN_OUT/VAR_INPUT declaration). Saves project.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      path: z.string().min(1).describe("New visualization path incl. parent, e.g. 'Application/VIS_Row'."),
      interface: z.string().optional().describe("Interface declaration, e.g. 'VAR_IN_OUT\\n\\tstItem : ST_Row;\\nEND_VAR'."),
      dryRun: zDryRun,
    },
    async (args: { projectFilePath: string; path: string; interface?: string; dryRun?: boolean }) => {
      const invalid = interfaceError(args.interface);
      if (invalid) return invalid;
      return runVisu<CreateResult>(
        scriptManager.prepareScriptWithHelpers('create_visualization', {
          PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir),
          VISU_PATH: sanitizePouPath(args.path),
          PAYLOAD_B64: encodeVisuPayload({ interface: args.interface ?? null, dryRun: args.dryRun ?? false }),
        }, VISU_HELPERS_RW),
        formatCreateResult,
        !args.dryRun
      );
    }
  );

  s.tool(
    'set_visualization_interface',
    'Reads (no declaration) or replaces the interface of a visualization; frames using it are refreshed. Saves project.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      path: z.string().min(1).describe("Visualization path, e.g. 'Application/VIS_Row'."),
      declaration: z.string().optional().describe("Full new declaration (VAR_IN_OUT ... END_VAR). Omit to read the current one."),
      dryRun: zDryRun,
    },
    async (args: { projectFilePath: string; path: string; declaration?: string; dryRun?: boolean }) => {
      const invalid = interfaceError(args.declaration);
      if (invalid) return invalid;
      return runVisu<InterfaceResult>(
        scriptManager.prepareScriptWithHelpers('set_visualization_interface', {
          PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir),
          VISU_PATH: sanitizePouPath(args.path),
          PAYLOAD_B64: encodeVisuPayload({ declaration: args.declaration ?? null, dryRun: args.dryRun ?? false }),
        }, args.declaration === undefined ? VISU_HELPERS_RO : VISU_HELPERS_RW),
        (d) => formatInterfaceResult(d, args.declaration === undefined),
        args.declaration !== undefined && !args.dryRun
      );
    }
  );

  s.tool(
    'add_visu_elements',
    'Adds elements (shapes, text field, button, check box, text input, frame...) with properties, actions and frame params. Saves project.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      path: z.string().min(1).describe("Visualization path, e.g. 'Application/VIS_Main'."),
      elements: z.array(z.object({
        type: z.string().min(1).describe("Element type, see list_visu_element_types (e.g. Rectangle, Ellipse, TextField, Button, CheckBox, TextInput, Frame)."),
        ...zShortcuts,
        props: zProps,
        frame: zFrame,
        actions: z.array(zAction).optional().describe("Input actions to add."),
        input: z.object({
          variable: z.string().optional(), inputType: z.string().optional(),
          min: z.union([z.string(), z.number()]).optional(), max: z.union([z.string(), z.number()]).optional(),
          dialogTitle: z.string().optional(), password: z.boolean().optional(),
        }).optional().describe("TextInput only: write-variable settings (limits min/max)."),
      })).min(1).describe("Elements to add, in z-order."),
      dryRun: zDryRun,
    },
    async (args: { projectFilePath: string; path: string; elements: AddElementSpec[]; dryRun?: boolean }) => {
      let elements;
      try { elements = prepareAddElements(args.elements); } catch (err) { return validationError(err); }
      return runVisu<AddResult>(
        scriptManager.prepareScriptWithHelpers('add_visu_elements', {
          PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir),
          VISU_PATH: sanitizePouPath(args.path),
          PAYLOAD_B64: encodeVisuPayload({ elements, dryRun: args.dryRun ?? false }),
          TEMPLATE_FILE: VISU_TEMPLATE_FILE,
        }, VISU_HELPERS_RW),
        formatAddResult,
        !args.dryRun
      );
    }
  );

  s.tool(
    'update_visu_elements',
    'Changes element properties, frame references/params, removes or adds input actions by uid or name; only given fields change. Saves.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      path: z.string().min(1).describe("Visualization path, e.g. 'Application/VIS_Main'."),
      updates: z.array(z.object({
        element: z.string().min(1).describe("Element uid (from get_visualization) or element name."),
        ...zShortcuts,
        props: zProps,
        frame: zFrame,
        removeActions: z.array(z.object({
          event: zEvent,
          index: z.number().int().min(0).describe("Index within the event, as listed by get_visualization (state before the call)."),
          type: z.string().min(1).describe("Action type as listed by get_visualization; must match."),
        })).optional().describe("Input actions to remove; runs before addActions. Edit = remove + add."),
        addActions: z.array(zAction).optional().describe("Input actions to add (existing ones are kept)."),
      })).min(1),
      dryRun: zDryRun,
    },
    async (args: { projectFilePath: string; path: string; updates: UpdateElementSpec[]; dryRun?: boolean }) => {
      let updates;
      try { updates = prepareUpdates(args.updates); } catch (err) { return validationError(err); }
      return runVisu<UpdateResult>(
        scriptManager.prepareScriptWithHelpers('update_visu_elements', {
          PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir),
          VISU_PATH: sanitizePouPath(args.path),
          PAYLOAD_B64: encodeVisuPayload({ updates, dryRun: args.dryRun ?? false }),
        }, VISU_HELPERS_RW),
        formatUpdateResult,
        !args.dryRun
      );
    }
  );

  s.tool(
    'delete_visu_elements',
    'Deletes elements of a visualization by uid or element name. Saves project (a native backup is written first).',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      path: z.string().min(1).describe("Visualization path, e.g. 'Application/VIS_Main'."),
      elements: z.array(z.string().min(1)).min(1).describe("Element uids or names."),
      dryRun: zDryRun,
    },
    async (args: { projectFilePath: string; path: string; elements: string[]; dryRun?: boolean }) => runVisu<DeleteResult>(
      scriptManager.prepareScriptWithHelpers('delete_visu_elements', {
        PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir),
        VISU_PATH: sanitizePouPath(args.path),
        PAYLOAD_B64: encodeVisuPayload({ elements: args.elements, dryRun: args.dryRun ?? false }),
      }, VISU_HELPERS_RW),
      formatDeleteResult,
      !args.dryRun
    )
  );

  s.tool(
    'list_visu_element_types',
    'Lists supported visualization element types, or the property paths of one type (kind, default, enum values).',
    {
      type: z.string().optional().describe("Element type for the property list, e.g. 'TextField'. Omit for all types."),
    },
    async (args: { type?: string }) => {
      try {
        return { content: [{ type: 'text' as const, text: formatElementTypes(args.type) }], isError: false };
      } catch (err) {
        return validationError(err);
      }
    }
  );

  s.tool(
    'delete_object',
    'Deletes a project object (POU, DUT, GVL, folder, etc.) from the CODESYS project. WARNING: This is destructive and cannot be undone. System nodes (Application, Device, Plc Logic, Library Manager, Project Settings, Task Configuration, etc.) are refused.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      objectPath: z.string().describe("Full relative path to the object to delete (e.g., 'Application/MyPOU')."),
    },
    async (args: { projectFilePath: string; objectPath: string }) => {
      const escProjPath = resolvePath(args.projectFilePath, workspaceDir);
      const sanObjPath = sanitizePouPath(args.objectPath);
      // Refuse to delete system nodes by EXACT PATH MATCH - the previous
      // last-segment-only check produced false positives (a user folder
      // named `MainTask` under `Application/SomeFolder/MainTask` was wrongly
      // refused). Match the exact canonical paths instead, plus reject any
      // top-level path (no `/`).
      const SYSTEM_PATHS = new Set([
        'Application',
        'Device',
        'Project Settings',
        '__VisualizationStyle',
        'Device/Plc Logic',
        'Device/Plc Logic/Application',
        'Application/Library Manager',
        'Device/Plc Logic/Application/Library Manager',
        'Application/Task Configuration',
        'Device/Plc Logic/Application/Task Configuration',
        'Application/Task Configuration/MainTask',
        'Device/Plc Logic/Application/Task Configuration/MainTask',
        'Device/Communication',
        'Device/Communication/Ethernet',
        'Device/SoftMotion General Axis Pool',
      ]);
      if (sanObjPath === '' || !sanObjPath.includes('/') || SYSTEM_PATHS.has(sanObjPath)) {
        return {
          content: [{
            type: 'text' as const,
            text: `Refused: '${sanObjPath || '(empty)'}' is a system node or top-level object. delete_object only operates on user objects nested under a parent (e.g. 'Application/MyPOU').`,
          }],
          isError: true,
        };
      }
      const script = scriptManager.prepareScriptWithHelpers(
        'delete_object',
        {
          PROJECT_FILE_PATH: escProjPath,
          OBJECT_PATH: sanObjPath,
        },
        ['_text_utils', 'ensure_project_open', 'find_object_by_path']
      );
      const result = await executor.executeScript(script);
      return formatToolResponse(
        result,
        `Object '${sanObjPath}' deleted from ${args.projectFilePath}. Project saved.`
      );
    }
  );

  s.tool(
    'rename_object',
    'Rename a project object; with updateReferences the CODESYS refactoring also rewrites every reference (and task calls). dryRun lists affected objects.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      objectPath: z.string().describe("Path of the object, e.g. 'Application/FB_Pump', 'Application/GVL'. Applications are never renamed."),
      newName: z.string().describe("New name (valid IEC identifier)."),
      updateReferences: z.boolean().optional().describe("Rewrite all references through the CODESYS refactoring (declarations, calls, qualified access, task calls). Default false: only the object is renamed."),
      dryRun: z.boolean().optional().describe("With updateReferences: list the objects that would change, change nothing."),
    },
    async (args: { projectFilePath: string; objectPath: string; newName: string; updateReferences?: boolean; dryRun?: boolean }) => {
      const escProjPath = resolvePath(args.projectFilePath, workspaceDir);
      const sanObjPath = sanitizePouPath(args.objectPath);
      const newName = args.newName.trim();
      const bad = checkIdentifier(newName);
      if (bad) return { content: [{ type: 'text' as const, text: `Error: ${bad}` }], isError: true };
      if (!args.updateReferences) {
        if (args.dryRun) return { content: [{ type: 'text' as const, text: 'Error: dryRun needs updateReferences=true.' }], isError: true };
        const script = scriptManager.prepareScriptWithHelpers(
          'rename_object',
          { PROJECT_FILE_PATH: escProjPath, OBJECT_PATH: sanObjPath, NEW_NAME: newName },
          ['_text_utils', 'ensure_project_open', 'find_object_by_path']
        );
        const result = await executor.executeScript(script);
        return formatToolResponse(
          result,
          `Object '${sanObjPath}' renamed to '${newName}' in ${args.projectFilePath}. Project saved. References were not changed (updateReferences=true rewrites them).`
        );
      }
      return runRefactorRename(escProjPath, { kind: 'object', objectPath: sanObjPath, newName, dryRun: args.dryRun ?? false });
    }
  );

  s.tool(
    'rename_variable',
    'Rename a variable of a POU, GVL or DUT and every reference to it with the CODESYS refactoring (no text search). dryRun lists affected objects.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      objectPath: z.string().describe("Object that declares the variable: POU, GVL or DUT, e.g. 'Application/FB_Pump', 'Application/GVL'."),
      variable: z.string().min(1).describe("Current variable name."),
      newName: z.string().describe("New name (valid IEC identifier)."),
      dryRun: z.boolean().optional().describe("List the objects that would change, change nothing (default false)."),
    },
    async (args: { projectFilePath: string; objectPath: string; variable: string; newName: string; dryRun?: boolean }) => {
      const newName = args.newName.trim();
      const bad = checkIdentifier(newName);
      if (bad) return { content: [{ type: 'text' as const, text: `Error: ${bad}` }], isError: true };
      return runRefactorRename(resolvePath(args.projectFilePath, workspaceDir), {
        kind: 'variable', objectPath: sanitizePouPath(args.objectPath), variable: args.variable.trim(), newName, dryRun: args.dryRun ?? false,
      });
    }
  );

  async function runRefactorRename(escProjPath: string, payload: Record<string, unknown>) {
    const script = scriptManager.prepareScriptWithHelpers(
      'refactor_rename',
      { PROJECT_FILE_PATH: escProjPath, PAYLOAD_B64: encodePayload(payload) },
      ['_text_utils', 'ensure_project_open', 'find_object_by_path', '_pou_text_utils', '_task_utils', '_refactor_utils']
    );
    const result = await executor.executeScript(script, 120_000);
    if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return failureResponse(result);
    const parsed = parseResultJson<RefactorResult>(result.output);
    if (!parsed.ok) return unreadableResponse(parsed.error, !payload.dryRun);
    return { content: [{ type: 'text' as const, text: formatRefactorResult(parsed.data) }], isError: false };
  }

  s.tool(
    'get_all_pou_code',
    'Reads the declaration and implementation code of every POU/DUT/GVL in the project. Returns all code in a single response for bulk review.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
    },
    async (args: { projectFilePath: string }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const script = scriptManager.prepareScriptWithHelpers(
        'get_all_pou_code', { PROJECT_FILE_PATH: escaped }, ['_text_utils', 'ensure_project_open']
      );
      const result = await executor.executeScript(script, 120_000); // 120s for large projects

      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) {
        return failureResponse(result);
      }

      // Parse the JSON output
      const codeStartMarker = '### ALL_POU_CODE_START ###';
      const codeEndMarker = '### ALL_POU_CODE_END ###';
      const startIdx = result.output.indexOf(codeStartMarker);
      const endIdx = result.output.indexOf(codeEndMarker);

      if (startIdx === -1 || endIdx === -1 || startIdx >= endIdx) {
        return {
          content: [{ type: 'text' as const, text: 'Could not parse POU code output.' }],
          isError: true,
        };
      }

      try {
        const jsonStr = result.output.substring(startIdx + codeStartMarker.length, endIdx).trim();
        const allCode: Array<{ path: string; type: string; declaration?: string; implementation?: string }> = JSON.parse(jsonStr);

        if (allCode.length === 0) {
          return {
            content: [{ type: 'text' as const, text: 'No POUs with code found in the project.' }],
            isError: false,
          };
        }

        // Format output
        const sections = allCode.map((item) => {
          let section = `\n=== ${item.path} (${item.type}) ===`;
          if (item.declaration) {
            section += `\n// ----- Declaration -----\n${item.declaration}`;
          }
          if (item.implementation) {
            section += `\n// ----- Implementation -----\n${item.implementation}`;
          }
          return section;
        });

        return {
          content: [{ type: 'text' as const, text: `${allCode.length} object(s) with code:\n${sections.join('\n')}` }],
          isError: false,
        };
      } catch {
        return {
          content: [{ type: 'text' as const, text: 'Failed to parse POU code JSON.' }],
          isError: true,
        };
      }
    }
  );

  /** Read the open project for the source mirror; a string is the error text. */
  const collectMirror = async (projectFile: string, scope: string | undefined, includeNonText: boolean): Promise<Collected | string> => {
    const script = scriptManager.prepareScriptWithHelpers('mirror_collect', collectParams(projectFile, scope, includeNonText), COLLECT_HELPERS);
    const result = await executor.executeScript(script, 300_000);
    if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return failureResponse(result).content[0].text;
    const parsed = parseResultJson<RawMirror>(result.output);
    if (!parsed.ok) return unreadableResultText(parsed.error, false);
    return fromCollected(parsed.data, scope, {
      tool: `codesys-mcp ${SERVER_VERSION}`, codesysVersion: config.profileName, includeNonText,
    });
  };
  const mirrorReply = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], isError });
  const defaultMirrorDir = (projectFile: string): string =>
    path.join(path.dirname(projectFile), `${path.basename(projectFile, path.extname(projectFile))}.src`);

  /** Compile after an import; the import itself has already succeeded and been saved. */
  const compileReport = async (projectFile: string): Promise<string> => {
    const script = scriptManager.prepareScriptWithHelpers(
      'compile_project', { PROJECT_FILE_PATH: projectFile }, ['_text_utils', 'ensure_project_open', '_app_select', '_message_store']
    );
    const result = await executor.executeScript(script, 120_000);
    if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) {
      return 'The import is saved, but the compile could not be run; call compile_project.';
    }
    const summary = await readMessagesSettled(projectFile, parseCompileOutput(result.output));
    return formatCompileSummary(summary, 'Compile after the import:').text;
  };

  s.tool(
    'export_source_mirror',
    "Writes the project's code and settings as a git-friendly text folder (one file per object). Read-only on the project.",
    {
      projectFilePath: z.string().describe("Path to the project file (must be the open project)."),
      outputDir: z.string().optional().describe("Target folder; default '<projectDir>/<projectName>.src'. Must be empty, new or an existing mirror (mirror.json); other files in it are never touched."),
      scope: z.string().optional().describe("Export only this subtree: path ('Application/Pumps') or glob over full tree paths ('**/FB_*'). The rest of an existing mirror stays as it is."),
      includeNonText: z.boolean().optional().describe("Also text lists, visualizations, tasks, libraries and graphical bodies (default true)."),
      dryRun: z.boolean().optional().describe("List the files that would change, write nothing (default false)."),
    },
    async (args: { projectFilePath: string; outputDir?: string; scope?: string; includeNonText?: boolean; dryRun?: boolean }) => {
      const projectFile = resolvePath(args.projectFilePath, workspaceDir);
      const dir = args.outputDir
        ? resolvePath(args.outputDir, workspaceDir)
        : defaultMirrorDir(projectFile);
      const started = Date.now();
      try {
        const c = await collectMirror(projectFile, args.scope, args.includeNonText ?? true);
        if (typeof c === 'string') return mirrorReply(c, true);
        const dryRun = args.dryRun ?? false;
        const written = writeSnapshot(dir, c.snapshot, c.treeOrder, { dryRun, scope: c.scope });
        return mirrorReply(formatExport(dir, written, c, dryRun, (Date.now() - started) / 1000));
      } catch (err) {
        return mirrorReply(`export_source_mirror: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    }
  );

  s.tool(
    'diff_source_mirror',
    'Compares a source mirror with the live project or with another mirror; lists added, removed and changed objects with diffs.',
    {
      baseDir: z.string().min(1).describe("Mirror folder from export_source_mirror: the 'before' side."),
      projectFilePath: z.string().optional().describe("Compare with this open project (nothing is written). Exactly one of projectFilePath / otherDir."),
      otherDir: z.string().optional().describe("Compare with this second mirror folder (no CODESYS needed)."),
      scope: z.string().optional().describe("Only this subtree: path or glob over full tree paths, e.g. '**/FB_*'."),
      maxDiffLines: z.number().int().min(1).max(5000).optional().describe("Diff lines per file (default 80); 5 times this in total."),
    },
    async (args: { baseDir: string; projectFilePath?: string; otherDir?: string; scope?: string; maxDiffLines?: number }) => {
      if ((args.projectFilePath === undefined) === (args.otherDir === undefined)) {
        return mirrorReply('diff_source_mirror: pass exactly one of projectFilePath and otherDir.', true);
      }
      try {
        const baseDir = resolvePath(args.baseDir, workspaceDir);
        const base = loadSnapshot(baseDir);
        let other;
        let otherLabel;
        if (args.otherDir !== undefined) {
          otherLabel = resolvePath(args.otherDir, workspaceDir);
          other = loadSnapshot(otherLabel);
        } else {
          otherLabel = resolvePath(args.projectFilePath as string, workspaceDir);
          // The whole project is read: a deleted or renamed object must not fail the scope lookup.
          const c = await collectMirror(otherLabel, undefined, true);
          if (typeof c === 'string') return mirrorReply(c, true);
          other = c.snapshot;
        }
        const perFile = args.maxDiffLines ?? 80;
        return mirrorReply(formatDiff(diffSnapshots(base, other, args.scope), {
          baseLabel: baseDir, otherLabel, maxLinesPerFile: perFile, maxLinesTotal: perFile * 5,
          warnings: [...base.warnings, ...other.warnings],
        }));
      } catch (err) {
        return mirrorReply(`diff_source_mirror: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    }
  );

  s.tool(
    'import_source_mirror',
    'Writes the ST objects of a source mirror back into the open project (restore). dryRun defaults to true; backup and rollback on failure.',
    {
      projectFilePath: z.string().describe("Path to the project file (must be the open project)."),
      mirrorDir: z.string().optional().describe("Mirror folder; default '<projectDir>/<projectName>.src'. The files as they are on disk now are imported."),
      scope: z.string().optional().describe("Import only this subtree: path or glob over full tree paths, e.g. 'Application/Pumps' or '**/FB_*'."),
      dryRun: z.boolean().optional().describe("Show what would change, write nothing (default TRUE). Pass false to apply."),
      deleteMissing: z.boolean().optional().describe("Also delete POUs, GVLs, DUTs and members that are in the project but not in the mirror (default false: only listed)."),
      force: z.boolean().optional().describe("Allow a mirror that was exported from a project with another name (default false)."),
      compile: z.boolean().optional().describe("Compile afterwards and report the messages (default true)."),
      maxDiffLines: z.number().int().min(1).max(5000).optional().describe("Diff lines per file (default 80); 5 times this in total."),
    },
    async (args: {
      projectFilePath: string; mirrorDir?: string; scope?: string; dryRun?: boolean; deleteMissing?: boolean;
      force?: boolean; compile?: boolean; maxDiffLines?: number;
    }) => {
      const projectFile = resolvePath(args.projectFilePath, workspaceDir);
      const dir = args.mirrorDir ? resolvePath(args.mirrorDir, workspaceDir) : defaultMirrorDir(projectFile);
      const dryRun = args.dryRun ?? true;
      try {
        const mirror = loadSnapshot(dir);
        const project = path.basename(projectFile);
        if (mirror.manifest.project.toLowerCase() !== project.toLowerCase() && !args.force) {
          return mirrorReply(`import_source_mirror: the mirror was exported from ${mirror.manifest.project}, not from ${project}. Pass force=true to import it anyway.`, true);
        }
        const c = await collectMirror(projectFile, undefined, true);
        if (typeof c === 'string') return mirrorReply(c, true);
        const plan = planImport(mirror, c.snapshot, { scope: args.scope, deleteMissing: args.deleteMissing });
        const perFile = args.maxDiffLines ?? 80;
        const body = formatObjects(plan.diffs, perFile, perFile * 5);
        const labels = { mirror: dir, project: projectFile };
        if (dryRun || !plan.ops.length) return mirrorReply(formatImport(plan, labels, dryRun, body));

        const script = scriptManager.prepareScriptWithHelpers(
          'mirror_import',
          { PROJECT_FILE_PATH: projectFile, PAYLOAD_B64: encodePayload({ ops: plan.ops }) },
          ['_text_utils', 'require_project_open', '_pou_text_utils', '_visu_utils', '_mirror_utils', '_backup_utils']
        );
        const result = await executor.executeScript(script, 600_000);
        if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return failureResponse(result);
        const parsed = parseResultJson<ImportResult>(result.output);
        if (!parsed.ok) return mirrorReply(unreadableResultText(parsed.error, true), true);
        let text = formatImport(plan, labels, false, body, parsed.data);
        if (args.compile ?? true) text += `\n\n${await compileReport(projectFile)}`;
        return mirrorReply(text);
      } catch (err) {
        return mirrorReply(`import_source_mirror: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    }
  );

  s.tool(
    'export_plcopen_xml',
    'Exports POUs, interfaces, GVLs and DUTs to a PLCopenXML file for other tools or projects. Read-only on the project.',
    {
      projectFilePath: z.string().describe("Path to the project file (must be the open project)."),
      objects: z.array(z.string().min(1)).min(1).max(200).describe("Object paths; a folder or application stands for everything below it, e.g. ['Application/Pumps', 'Application/GVL']."),
      outputFile: z.string().min(1).describe("Target .xml file."),
      overwrite: z.boolean().optional().describe("Replace an existing file (default false)."),
      includeFolders: z.boolean().optional().describe("Store the folder structure in the file (default true)."),
    },
    async (args: { projectFilePath: string; objects: string[]; outputFile: string; overwrite?: boolean; includeFolders?: boolean }) => {
      const file = resolvePath(args.outputFile, workspaceDir);
      try {
        if (path.extname(file).toLowerCase() !== '.xml') return mirrorReply('export_plcopen_xml: outputFile must end with .xml.', true);
        if (fs.existsSync(file) && !args.overwrite) return mirrorReply(`export_plcopen_xml: ${file} exists; pass overwrite=true to replace it.`, true);
        const script = scriptManager.prepareScriptWithHelpers(
          'plcopen_export',
          {
            PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir),
            PAYLOAD_B64: encodePayload({ paths: args.objects.map(sanitizePouPath), folders: args.includeFolders ?? true }),
          },
          ['_text_utils', 'require_project_open', 'find_object_by_path', '_pou_text_utils', '_visu_utils', '_mirror_utils']
        );
        const result = await executor.executeScript(script, 300_000);
        if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return failureResponse(result);
        const parsed = parseResultJson<ExportXmlResult>(result.output);
        if (!parsed.ok) return mirrorReply(`Could not parse the result: ${parsed.error}`, true);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, parsed.data.xml, 'utf8');
        return mirrorReply(formatXmlExport(file, parsed.data));
      } catch (err) {
        return mirrorReply(`export_plcopen_xml: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    }
  );

  s.tool(
    'import_plcopen_xml',
    'Imports a PLCopenXML file into an application or folder. dryRun defaults to true; existing objects are skipped unless conflict says otherwise.',
    {
      projectFilePath: z.string().describe("Path to the project file (must be the open project)."),
      inputFile: z.string().min(1).describe("PLCopenXML file."),
      targetPath: z.string().min(1).describe("Application or folder for new objects, e.g. 'Application/Pumps'."),
      conflict: z.enum(['skip', 'replace', 'rename']).optional().describe("Object name exists: skip (default), replace (backup first, stays in its folder), rename (import as <name>_1)."),
      useFolders: z.boolean().optional().describe("Recreate the folder structure stored in the file, seen from targetPath (default false)."),
      dryRun: z.boolean().optional().describe("List the objects and conflicts, write nothing (default TRUE). Pass false to apply."),
      compile: z.boolean().optional().describe("Compile afterwards and report the messages (default true)."),
    },
    async (args: {
      projectFilePath: string; inputFile: string; targetPath: string; conflict?: ConflictMode;
      useFolders?: boolean; dryRun?: boolean; compile?: boolean;
    }) => {
      const projectFile = resolvePath(args.projectFilePath, workspaceDir);
      const file = resolvePath(args.inputFile, workspaceDir);
      const mode = args.conflict ?? 'skip';
      const dryRun = args.dryRun ?? true;
      try {
        if (!fs.existsSync(file)) return mirrorReply(`import_plcopen_xml: ${file} does not exist.`, true);
        const objects = listXmlObjects(fs.readFileSync(file, 'utf8'));
        if (!objects.length) return mirrorReply(`import_plcopen_xml: ${file} holds no POU, DUT, GVL or interface.`, true);
        const script = scriptManager.prepareScriptWithHelpers(
          'plcopen_import',
          {
            PROJECT_FILE_PATH: projectFile,
            PAYLOAD_B64: encodePayload({
              file, target: sanitizePouPath(args.targetPath), names: objects.map((o) => o.name),
              conflict: mode, folders: args.useFolders ?? false, dryRun,
            }),
          },
          ['_text_utils', 'require_project_open', 'find_object_by_path', '_pou_text_utils', '_visu_utils', '_mirror_utils', '_backup_utils']
        );
        const result = await executor.executeScript(script, 600_000);
        if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return failureResponse(result);
        const parsed = parseResultJson<ImportXmlResult>(result.output);
        if (!parsed.ok) return mirrorReply(unreadableResultText(parsed.error, !dryRun), true);
        const r = parsed.data;
        let text = formatXmlImport(file, objects, mode, r);
        if (!dryRun && (args.compile ?? true) && (r.added.length || r.replaced.length)) text += `\n\n${await compileReport(projectFile)}`;
        return mirrorReply(text);
      } catch (err) {
        return mirrorReply(`import_plcopen_xml: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    }
  );

  s.tool(
    'search_code',
    'Regex (or literal substring) search across every POU/Method/Property/DUT/GVL textual body. Returns file:line:col hits. Graphical bodies with no textual_implementation are skipped.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      pattern: z.string().min(1).describe("Pattern to search for. Treated as a regex unless regex=false."),
      regex: z.boolean().optional().describe("If true (default), pattern is a regex. If false, pattern is a literal substring."),
      caseSensitive: z.boolean().optional().describe("If true (default), matching is case-sensitive."),
      includeDeclaration: z.boolean().optional().describe("If true (default), search declaration sections."),
      includeImplementation: z.boolean().optional().describe("If true (default), search implementation sections."),
      maxHits: z.number().int().positive().optional().describe("Cap the number of returned hits (default 1000)."),
    },
    async (args: {
      projectFilePath: string;
      pattern: string;
      regex?: boolean;
      caseSensitive?: boolean;
      includeDeclaration?: boolean;
      includeImplementation?: boolean;
      maxHits?: number;
    }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const script = scriptManager.prepareScriptWithHelpers(
        'search_code',
        {
          PROJECT_FILE_PATH: escaped,
          PATTERN: args.pattern,
          USE_REGEX: (args.regex ?? true) ? '1' : '0',
          CASE_SENSITIVE: (args.caseSensitive ?? true) ? '1' : '0',
          INCLUDE_DECL: (args.includeDeclaration ?? true) ? '1' : '0',
          INCLUDE_IMPL: (args.includeImplementation ?? true) ? '1' : '0',
          MAX_HITS: String(args.maxHits ?? 1000),
        },
        ['_text_utils', 'ensure_project_open']
      );
      const result = await executor.executeScript(script, 120_000);
      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) return failureResponse(result);
      const parsed = parseResultJson<{
        hits: Array<{ path: string; section: string; line: number; col: number; text: string; match: string }>;
        count: number;
        truncated: boolean;
        pattern: string;
      }>(result.output);
      if (!parsed.ok) return unreadableResponse(parsed.error, false);
      const { hits, count, truncated } = parsed.data;
      if (count === 0) {
        return {
          content: [{ type: 'text' as const, text: `No matches for /${args.pattern}/ in project.` }],
          isError: false,
        };
      }
      const lines = hits.map(h =>
        `${h.path}:${h.line}:${h.col} (${h.section}) ${h.text.trim()}`
      );
      const header = `${count} match(es)${truncated ? ' (truncated to maxHits)' : ''}:`;
      return {
        content: [{ type: 'text' as const, text: `${header}\n${lines.join('\n')}` }],
        isError: false,
      };
    }
  );

  // ─── Online/Runtime Tools ─────────────────────────────────────────────

  s.tool(
    'connect_to_device',
    'Log in to the PLC without transferring code; says if the project differs from the PLC. Choose the PLC with nodeAddress (+ ipAddress); ipAddress alone lists the scan nodes.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      applicationName: zApplicationName,
      ipAddress: z.string().optional().describe("Optional PLC IP address, only together with nodeAddress (the node address does not contain the IP; alone the call fails with the node list of the gateway scan). Leave both unset to use the address configured on the device, or simulation mode."),
      gatewayName: z.string().optional().describe("Optional gateway name (defaults to 'Gateway-1', the CODESYS install default). Only used with ipAddress or nodeAddress."),
      nodeAddress: z.string().optional().describe("Node address of the PLC from the gateway scan, e.g. '0301.10F7' (a call with ipAddress alone lists them). The node must be of the project's device kind."),
    },
    async (args: { projectFilePath: string; applicationName?: string; ipAddress?: string; gatewayName?: string; nodeAddress?: string }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const script = scriptManager.prepareScriptWithHelpers(
        'connect_to_device',
        {
          PROJECT_FILE_PATH: escaped,
          APPLICATION_NAME: appName(args),
          IP_ADDRESS: (args.ipAddress || '').trim(),
          GATEWAY_NAME: (args.gatewayName || '').trim(),
          NODE_ADDRESS: (args.nodeAddress || '').trim(),
        },
        ['_text_utils', 'ensure_project_open', '_app_select', 'ensure_online_connection']
      );
      const result = await executor.executeScript(script, 60_000);
      const node = result.output.match(/^Node address: (.+)$/m)?.[1]?.trim();
      const warn = result.output.match(/^Kind warning: (.+)$/m)?.[1]?.trim();
      const code = result.output.match(/^Code: (.+)$/m)?.[1]?.trim();
      return formatToolResponse(result, `Connected to device for ${args.projectFilePath}${node ? ` (node ${node})` : ''}.` +
        (code ? ` Code: ${code}` : '') +
        (warn ? ` WARNING: ${warn}.` : ''));
    }
  );

  s.tool(
    'set_credentials',
    'Set default username/password used for subsequent PLC logins. Use this once per session before connect_to_device when the runtime requires authentication. Both fields must be non-empty: CODESYS rejects empty username strings. If your runtime has no auth, do not call this tool.',
    {
      username: z.string().min(1).describe("Username (must be non-empty; CODESYS rejects empty strings)."),
      password: z.string().describe("Password."),
    },
    async (args: { username: string; password: string }) => {
      const script = scriptManager.prepareScript(
        'set_credentials',
        { USERNAME: args.username, PASSWORD: args.password }
      );
      const result = await executor.executeScript(script, 10_000);
      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) return failureResponse(result);
      return {
        content: [{ type: 'text' as const, text: `Default credentials set (user='${args.username}').` }],
        isError: false,
      };
    }
  );

  s.tool(
    'set_simulation_mode',
    'Toggle PLC simulation mode on/off for the project Device. Run before connect_to_device when no physical PLC is available; CODESYS will then simulate execution without a runtime gateway.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      enable: z.boolean().describe("True to enable simulation mode, false to disable."),
      verbose: z.boolean().optional().describe("If true, return the full script output (device list, verification, etc.). Default false returns a terse summary."),
    },
    async (args: { projectFilePath: string; enable: boolean; verbose?: boolean }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const script = scriptManager.prepareScriptWithHelpers(
        'set_simulation_mode',
        { PROJECT_FILE_PATH: escaped, ENABLE: args.enable ? 'true' : 'false' },
        ['_text_utils', 'ensure_project_open']
      );
      const result = await executor.executeScript(script, 30_000);
      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) return failureResponse(result);
      if (args.verbose === true) {
        return { content: [{ type: 'text' as const, text: result.output }], isError: false };
      }
      const afterMatch = result.output.match(/Simulation After:\s*(.+)/);
      const after = afterMatch ? afterMatch[1].trim() : 'unknown';
      return {
        content: [{ type: 'text' as const, text: `Simulation mode ${args.enable ? 'enabled' : 'disabled'} on device. Current state: ${after}` }],
        isError: false,
      };
    }
  );

  s.tool(
    'disconnect_from_device',
    'Disconnects (logs out) from the PLC runtime. No-op (success) if not connected.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      applicationName: zApplicationName,
    },
    async (args: { projectFilePath: string; applicationName?: string }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const script = scriptManager.prepareScriptWithHelpers(
        'disconnect_from_device', { PROJECT_FILE_PATH: escaped, APPLICATION_NAME: appName(args) },
        ['_text_utils', 'ensure_project_open', '_app_select', 'ensure_online_connection', '_online_values']
      );
      const result = await executor.executeScript(script);
      const left = forcedFromOutput(result.output, 'Forced variables left on the PLC');
      const note = left && left.length
        ? ` Still forced on the PLC (not released): ${left.join(', ')}. Release with release_force after connecting again.`
        : '';
      return formatToolResponse(result, `Disconnected from device for ${args.projectFilePath}.${note}`);
    }
  );

  s.tool(
    'get_application_state',
    'Report the running PLC application state (run / stop / exception) plus login status. Connect first.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      applicationName: zApplicationName,
    },
    { readOnlyHint: true },
    async (args: { projectFilePath: string; applicationName?: string }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const script = scriptManager.prepareScriptWithHelpers(
        'get_application_state', { PROJECT_FILE_PATH: escaped, APPLICATION_NAME: appName(args) },
        ['_text_utils', 'ensure_project_open', '_app_select', 'ensure_online_connection', '_online_values']
      );
      const result = await executor.executeScript(script);

      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) {
        return failureResponse(result);
      }

      // Parse state from output
      const stateMatch = result.output.match(/State:\s*(.+)/);
      const loggedInMatch = result.output.match(/Logged In:\s*(.+)/);
      const appMatch = result.output.match(/Application:\s*(.+)/);

      const lines = [
        `Application: ${appMatch ? appMatch[1].trim() : 'Unknown'}`,
        `State: ${stateMatch ? stateMatch[1].trim() : 'Unknown'}`,
        `Logged In: ${loggedInMatch ? loggedInMatch[1].trim() : 'Unknown'}`,
      ];
      const exception = result.output.match(/^Exception Active: (yes|no)$/m)?.[1];
      if (exception) lines.push(exceptionLine(exception === 'yes'));
      const forced = forcedFromOutput(result.output, 'Forced variables');
      if (forced) lines.push(`Forced variables: ${forced.length}${forced.length ? ` (${forced.join(', ')})` : ''}`);
      const open = unfinishedNote([auditPathFor(escaped)]);
      if (open) lines.push(open);
      const text = lines.join('\n');

      return {
        content: [{ type: 'text' as const, text }],
        isError: false,
      };
    }
  );

  s.tool(
    'read_variable',
    "Read a live variable from the PLC: a value, a whole array or structure, or a range 'GVL.a[3..7]' (max 200 values). Path 'GVL.x' / 'PRG.x', no 'Application.'. Connect first.",
    {
      projectFilePath: z.string().describe("Path to the project file."),
      applicationName: zApplicationName,
      variablePath: z.string().describe("Variable path. Examples: 'GVL.iCount', 'PLC_PRG.bMotor', 'GVL.stCam.aRoi[3].iValueMm', a whole array 'GVL.aValues', a range of the last index 'GVL.aValues[3..7]' or 'GVL.aGrid[1..2, 0..1]'. No 'Application.' prefix."),
    },
    { readOnlyHint: true },
    async (args: { projectFilePath: string; applicationName?: string; variablePath: string }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const script = scriptManager.prepareScriptWithHelpers(
        'read_variable',
        {
          PROJECT_FILE_PATH: escaped,
          APPLICATION_NAME: appName(args),
          VARIABLE_PATH: args.variablePath.trim(),
        },
        ['_text_utils', 'ensure_project_open', '_app_select', 'ensure_online_connection', '_var_resolve']
      );
      const result = await executor.executeScript(script);

      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) {
        // Path / bounds refused, or the batch read failed: only the reason.
        const refused = /^READ_ERROR: (.+)$/m.exec(result.output);
        if (refused) return { content: [{ type: 'text' as const, text: refused[1].trim() }], isError: true };
        return failureResponse(result);
      }

      // Parse the structured RESULT_JSON block; multi-line struct values
      // survive intact via this channel (the previous regex Value: capture
      // truncated at the first newline).
      const parsed = parseResultJson<ReadVariableResult>(result.output);
      if (!parsed.ok) {
        return unreadableResponse(parsed.error, false);
      }
      const text = formatReadVariable(parsed.data);
      return {
        content: [{ type: 'text' as const, text }],
        isError: false,
      };
    }
  );

  // ─── Gated online tools (dev/SPEC_ONLINE_SAFETY.md step 2) ─────────────
  //
  // A gated tool runs its script in preview mode (changes nothing). On a
  // trusted target it then runs at once; elsewhere it answers with a code and
  // a server-written summary, and confirm_online_action(code, summary) runs
  // the action stored with the code: audit `start` line first, then the script,
  // which compares target and state right before the action (GATE_REFUSED).

  const ONLINE_VALUE_HELPERS = ['_text_utils', 'ensure_project_open', 'require_project_open', '_app_select', 'ensure_online_connection', '_online_values', '_online_target'];
  const GATED_HELPERS = ['_text_utils', 'ensure_project_open', '_app_select', 'ensure_online_connection', '_online_values', '_online_target'];

  type ToolResponse = { content: Array<{ type: 'text'; text: string }>; isError: boolean };
  const textResponse = (text: string, isError: boolean): ToolResponse => ({ content: [{ type: 'text' as const, text }], isError });

  /** Lower-case paths forced by force_variable in this server session (release preview mark). */
  const sessionForced = new Set<string>();

  interface GatedSpec {
    tool: string;
    projectFilePath: string;
    /** Parameters of the action (logged; stored with the code). */
    params: unknown;
    run: (gateB64: string) => Promise<IpcResult>;
    /** Text when the preview shows there is nothing to do (no code is issued). */
    nothingToDo?: (preview: PreviewData) => string | null;
    /** Reply of a run that was not refused by the gate. */
    finish: (result: IpcResult) => { text: string; isError: boolean; after?: unknown };
  }

  function failureText(result: IpcResult): string {
    const refused = appRefusal(result.output);
    if (refused) return refused;
    const reason = scriptErrorReason(result.output);
    return reason ? `${reason}${credentialHint(result.output)}` : failureResponse(result).content[0].text;
  }

  async function gatePreview(spec: GatedSpec): Promise<{ info: GateInfo; preview: PreviewData } | { error: ToolResponse }> {
    let r: IpcResult;
    try {
      r = await spec.run(gateB64({ mode: 'preview' }));
    } catch (err) {
      return { error: textResponse(`${err instanceof Error ? err.message : String(err)} (preview only: nothing was changed)`, true) };
    }
    if (!(r.success && r.output.includes('SCRIPT_SUCCESS'))) return { error: textResponse(failureText(r), true) };
    const parsed = parseResultJson<{ gate: GateInfo; preview: PreviewData }>(r.output);
    if (!parsed.ok || !parsed.data.gate) return { error: unreadableResponse(parsed.ok ? 'the preview has no gate block.' : parsed.error, false) };
    return { info: parsed.data.gate, preview: parsed.data.preview };
  }

  /** Preview reply with a new code and summary; `prefix` (a refusal) makes it an error. */
  function previewReply(spec: GatedSpec, info: GateInfo, preview: PreviewData, prefix = ''): ToolResponse {
    const summary = summaryLine(spec.tool, info, preview);
    const code = gate.issue({ tool: spec.tool, summary, target: info.target, state: info.state, preview, payload: spec });
    const text = formatPreview(spec.tool, info, preview, code, summary, gate.ttlMinutes, sessionForced);
    return textResponse(prefix ? `${prefix}\n${text}` : text, !!prefix);
  }

  async function newPreview(spec: GatedSpec, prefix: string): Promise<ToolResponse> {
    const p = await gatePreview(spec);
    if ('error' in p) return textResponse(`${prefix}\nNo new preview: ${p.error.content[0].text}`, true);
    return previewReply(spec, p.info, p.preview, prefix);
  }

  const readOnlyRefusal = (tool: string) =>
    textResponse(`Refused: the online policy of this server is read-only; ${tool} is not allowed. Nothing was changed.`, true);

  /** Gated tool call: runs at once on a trusted target, else answers with a preview, a code and a summary. */
  async function runGated(spec: GatedSpec): Promise<ToolResponse> {
    if (gate.policy === 'read-only') return readOnlyRefusal(spec.tool);
    const p = await gatePreview(spec);
    if ('error' in p) return p.error;
    const idle = spec.nothingToDo?.(p.preview);
    if (idle) return textResponse(`${formatTarget(p.info)}\n${idle} Nothing was changed.`, false);
    if (!gate.isTrusted(p.info.target)) return previewReply(spec, p.info, p.preview);
    return executeGated(spec, p.info, p.preview, true);
  }

  /** confirm_online_action: runs the stored action of a code whose summary matches. */
  async function confirmGated(code: string, summary: string): Promise<ToolResponse> {
    if (gate.policy === 'read-only') return readOnlyRefusal('confirm_online_action');
    const c = gate.consume(code, summary);
    if (!c.ok) {
      const prefix = `REFUSED: ${c.reason}. Nothing was changed.`;
      return c.pending ? newPreview(c.pending.payload, prefix) : textResponse(prefix, true);
    }
    const p = c.pending;
    return executeGated(p.payload, { target: p.target, state: p.state, loggedIn: true, forced: null }, p.preview as PreviewData, false);
  }

  async function executeGated(spec: GatedSpec, info: GateInfo, preview: PreviewData, trusted: boolean): Promise<ToolResponse> {
    const audit = new AuditLog(auditPathFor(resolvePath(spec.projectFilePath, workspaceDir)), SERVER_VERSION);
    auditFiles.add(audit.file);
    const action = { tool: spec.tool, target: info.target, parameters: spec.params, before: preview, trusted };
    let id: string;
    try {
      id = audit.start(action);
    } catch (err) {
      return textResponse(`Refused: the audit log ${audit.file} cannot be written (${err instanceof Error ? err.message : String(err)}). Nothing was changed.`, true);
    }
    let result: IpcResult;
    try {
      result = await spec.run(gateB64({ mode: 'run', expected: { target: info.target, state: info.state } }));
    } catch (err) {
      // CODESYS died or the call timed out while the action ran: the outcome
      // is unknown, so the audit `start` stays open (status lists it).
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof StillRunningError && launcher) {
        // The late result closes the audit line when it arrives (spec 2.2).
        launcher.onLateResult(err.running.requestId, (late) => {
          const lateRefused = late.output.match(/GATE_REFUSED: (.+?)\.?$/m)?.[1];
          if (lateRefused) { audit.finish(id, action, 'refused', undefined, lateRefused); return; }
          const f = spec.finish(late);
          const auditError = audit.finish(id, action, f.isError ? 'failed' : 'done', f.after, f.isError ? f.text.slice(0, 2000) : undefined);
          if (!f.isError && !auditError) audit.supersede(id, action);
        });
        return textResponse(`${formatTarget(info)}\n${msg}\nThe audit log keeps action ${id} open until the result arrives (${audit.file}).`, true);
      }
      return textResponse(`${formatTarget(info)}\n${msg}\nOutcome unknown: check the PLC. The audit log keeps action ${id} open (${audit.file}).`, true);
    }
    const refused = result.output.match(/GATE_REFUSED: (.+?)\.?$/m)?.[1];
    if (refused) {
      audit.finish(id, action, 'refused', undefined, refused);
      return newPreview(spec, `REFUSED: ${refused}. Nothing was changed.`);
    }
    const f = spec.finish(result);
    const auditError = audit.finish(id, action, f.isError ? 'failed' : 'done', f.after, f.isError ? f.text.slice(0, 2000) : undefined);
    const closed = !f.isError && !auditError ? audit.supersede(id, action) : [];
    const t = info.target;
    const head = [
      formatTarget(info),
      trusted ? `Trusted target (${String(t.gateway)}/${String(t.node)}): ran without confirmation (--trusted-target).` : null,
    ].filter(Boolean).join('\n');
    const tail = (auditError ? `\nWARNING: the audit log could not be completed: ${auditError}` : '') +
      (closed.length ? `\nEarlier ${spec.tool} action(s) with unknown outcome on this target are now superseded: ${closed.join(', ')}.` : '');
    return textResponse(`${head}\n${f.text}${tail}`, f.isError);
  }

  const gatedAnnotations = { destructiveHint: true, readOnlyHint: false, idempotentHint: false, openWorldHint: true };

  /** Gated tool: annotations only; the client prompt is on confirm_online_action. */
  function gatedTool(name: string, description: string, shape: Record<string, unknown>, handler: (args: never) => Promise<ToolResponse>) {
    s.registerTool(name, { description, inputSchema: shape, annotations: gatedAnnotations }, handler);
  }

  s.registerTool('confirm_online_action', {
    description: 'Run an online action previewed by a gated tool. Pass its code and its Summary line exactly; show the summary to the user first.',
    inputSchema: {
      code: z.string().min(1).describe('Code from the preview (4 characters).'),
      summary: z.string().min(1).describe('The "Summary:" line of the preview, without the "Summary: " prefix, copied exactly.'),
    },
    annotations: gatedAnnotations,
    ...(config.clientPrompt ? { _meta: { 'anthropic/requiresUserInteraction': true } } : {}),
  }, async (args: { code: string; summary: string }) => confirmGated(args.code, args.summary));

  function onlineValuesSpec(tool: string, projectFilePath: string, payload: OnlinePayload, applicationName = ''): GatedSpec {
    const escaped = resolvePath(projectFilePath, workspaceDir);
    return {
      tool, projectFilePath,
      params: { projectFilePath: escaped, ...(applicationName ? { applicationName } : {}), ...payload },
      run: (gateB64) => executor.executeScript(scriptManager.prepareScriptWithHelpers(
        'online_values',
        { PROJECT_FILE_PATH: escaped, APPLICATION_NAME: applicationName, PAYLOAD_B64: encodeOnlinePayload(payload), GATE_B64: gateB64 },
        ONLINE_VALUE_HELPERS
      ), 120_000),
      finish: (result) => {
        if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return { text: failureText(result), isError: true };
        const parsed = parseResultJson<OnlineResult>(result.output);
        if (!parsed.ok) return { text: unreadableResponse(parsed.error, true).content[0].text, isError: true };
        const r = parsed.data;
        if (r.action === 'force') for (const i of r.items ?? []) sessionForced.add(i.path.toLowerCase());
        if (r.action === 'release') for (const i of r.items ?? []) sessionForced.delete(i.path.toLowerCase());
        const { text, isError } = formatOnlineResult(r);
        return { text, isError, after: { items: r.items, forcedAfter: r.forcedAfter, errors: r.errors } };
      },
    };
  }

  function argError(err: unknown) {
    return textResponse(err instanceof Error ? err.message : String(err), true);
  }

  const zValueSpec = z.object({
    variablePath: z.string().min(1).describe("Variable path, e.g. 'PLC_PRG.iSpeed', 'GVL.astRows[5].x'. No 'Application.' prefix."),
    value: z.string().min(1).describe("IEC literal, e.g. 'TRUE', '42', 'INT#-3', '3.14', \"'text'\"."),
  });

  gatedTool(
    'write_variable',
    'Write PLC variable(s) once (no force). Gated: preview + code, run with confirm_online_action. Refused if forced or foreign prepared values exist.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      applicationName: zApplicationName,
      variablePath: z.string().optional().describe("Single variable path (with value). No 'Application.' prefix."),
      value: z.string().optional().describe("Value for variablePath as IEC literal (e.g. 'TRUE', '42', 'INT#-3', '3.14')."),
      values: z.array(zValueSpec).min(1).max(MAX_ONLINE_ITEMS).optional().describe(
        `Several variables written in one commit (1..${MAX_ONLINE_ITEMS}); instead of variablePath + value. All paths are read first: one bad path writes nothing.`
      ),
    },
    async (args: { projectFilePath: string; applicationName?: string; variablePath?: string; value?: string; values?: Array<{ variablePath: string; value: string }> }) => {
      let items;
      try { items = valueItems(args); } catch (err) { return argError(err); }
      return runGated(onlineValuesSpec('write_variable', args.projectFilePath, { action: 'write', items }, appName(args)));
    }
  );

  gatedTool(
    'force_variable',
    'Force PLC variable(s) until release_force (survives logout and IDE exit; a download removes it). Gated: preview, then confirm_online_action.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      applicationName: zApplicationName,
      values: z.array(zValueSpec).min(1).max(MAX_ONLINE_ITEMS).describe(
        `Variables and forced values (1..${MAX_ONLINE_ITEMS}). Forcing a forced variable again changes its value.`
      ),
    },
    async (args: { projectFilePath: string; applicationName?: string; values: Array<{ variablePath: string; value: string }> }) => {
      let items;
      try { items = valueItems({ values: args.values }); } catch (err) { return argError(err); }
      return runGated(onlineValuesSpec('force_variable', args.projectFilePath, { action: 'force', items }, appName(args)));
    }
  );

  gatedTool(
    'release_force',
    'Release forced PLC variables (also IDE forces): variablePaths or all; restore = value before the force. Gated: preview, then confirm_online_action.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      applicationName: zApplicationName,
      variablePaths: z.array(z.string().min(1)).min(1).max(MAX_ONLINE_ITEMS).optional().describe("Forced variables to release (as list_forced_variables shows them; full path for entries listed without scope)."),
      all: z.boolean().optional().describe("true: release every forced variable of the application, also those forced in the IDE."),
      restore: z.boolean().optional().describe("Default false: the variable keeps the forced value until the program writes it. true: the value from before the force is written back."),
    },
    async (args: { projectFilePath: string; applicationName?: string; variablePaths?: string[]; all?: boolean; restore?: boolean }) => {
      let payload;
      try { payload = releasePayload(args); } catch (err) { return argError(err); }
      return runGated({
        ...onlineValuesSpec('release_force', args.projectFilePath, payload, appName(args)),
        nothingToDo: (p) => ((p.items ?? []).length ? null : 'Nothing is forced, so there is nothing to release.'),
      });
    }
  );

  s.tool(
    'list_forced_variables',
    'List the forced variables of the application with their current values (also IDE forces), plus uncommitted prepared values. Connect first.',
    {
      projectFilePath: z.string().describe("Path to the project file (must be the open project)."),
      applicationName: zApplicationName,
    },
    { readOnlyHint: true },
    async (args: { projectFilePath: string; applicationName?: string }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const result = await executor.executeScript(scriptManager.prepareScriptWithHelpers(
        'online_values',
        { PROJECT_FILE_PATH: escaped, APPLICATION_NAME: appName(args), PAYLOAD_B64: encodeOnlinePayload({ action: 'list' }), GATE_B64: '' },
        ONLINE_VALUE_HELPERS
      ), 60_000);
      if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return textResponse(failureText(result), true);
      const parsed = parseResultJson<OnlineResult>(result.output);
      if (!parsed.ok) return unreadableResponse(parsed.error, false);
      const { text, isError } = formatOnlineResult(parsed.data);
      return textResponse(text, isError);
    }
  );

  gatedTool(
    'download_to_device',
    "Download the application (mode auto / online_change / full; boot application). Gated: preview, then confirm_online_action. Removes all forces.",
    {
      projectFilePath: z.string().describe("Path to the project file."),
      applicationName: zApplicationName,
      mode: z.enum(['auto', 'online_change', 'full']).optional().describe(
        "Download strategy. 'auto' (default): OnlineChangeOption.Try, online change if possible, else full download (retried with .Never if Try raises). " +
        "'online_change': .Force, online change only; if not possible nothing changes and the call fails. 'full': .Never, always a full download (stops the application)."
      ),
      restoreState: z.boolean().optional().describe(
        "Default true: if the application was running before the download, start it again afterwards (a full download leaves it in STOP). " +
        "Reading the previous state needs a login; when not logged in, a login without code transfer is done first."
      ),
      createBootApplication: z.boolean().optional().describe(
        "Default true: create the boot application after the download, so the change survives a power cycle of the PLC. " +
        "false is refused when the application setting makes CODESYS create one anyway (default: on every full download)."
      ),
    },
    async (args: { projectFilePath: string; applicationName?: string; mode?: 'auto' | 'online_change' | 'full'; restoreState?: boolean; createBootApplication?: boolean }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const mode = args.mode || 'auto';
      const restoreState = args.restoreState !== false;
      const createBoot = args.createBootApplication !== false;
      return runGated({
        tool: 'download_to_device', projectFilePath: args.projectFilePath,
        params: { projectFilePath: escaped, ...(appName(args) ? { applicationName: appName(args) } : {}), mode, restoreState, createBootApplication: createBoot },
        run: (gateB64) => executor.executeScript(scriptManager.prepareScriptWithHelpers(
          'download_to_device',
          { PROJECT_FILE_PATH: escaped, APPLICATION_NAME: appName(args), MODE: mode, RESTORE_STATE: restoreState ? 'true' : 'false', CREATE_BOOT: createBoot ? 'true' : 'false', GATE_B64: gateB64 },
          GATED_HELPERS
        ), 120_000),
        finish: (result) => {
          if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return { text: failureText(result), isError: true };
          const line = (label: string) => result.output.match(new RegExp(`^${label}: (.+)$`, 'm'))?.[1]?.trim();
          const option = line('Login option');
          const before = line('State before') ?? 'unknown';
          const after = line('State after') ?? 'unknown';
          const restarted = line('Restarted') === 'yes';
          const boot = line('Boot application') ?? 'unknown';
          const stateText = restoreState
            ? ` Application state: ${before} -> ${after}${restarted ? ' (restarted after the download)' : ''}.`
            : ` Application state: ${after} (restoreState=false).`;
          const removed = forcedFromOutput(result.output, 'Forces removed by the download');
          const still = forcedFromOutput(result.output, 'Forced variables');
          const forceText =
            (removed && removed.length ? ` Forces removed by the download: ${removed.join(', ')}.` : '') +
            (still && still.length ? ` Still forced: ${still.join(', ')}.` : '');
          return {
            text: `Application downloaded to device for ${args.projectFilePath} (mode=${mode}${option ? `, OnlineChangeOption.${option}` : ''}).${stateText} Boot application: ${boot}.${forceText}`,
            isError: boot.startsWith('FAILED'),
            after: { loginOption: option, stateBefore: before, stateAfter: after, restarted, bootApplication: boot, forcesRemoved: removed, stillForced: still },
          };
        },
      });
    }
  );

  gatedTool(
    'start_stop_application',
    'Start or stop the PLC application. Gated: preview, then confirm_online_action.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      applicationName: zApplicationName,
      action: z.enum(['start', 'stop']).describe("Action to perform."),
    },
    async (args: { projectFilePath: string; applicationName?: string; action: 'start' | 'stop' }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      return runGated({
        tool: 'start_stop_application', projectFilePath: args.projectFilePath,
        params: { projectFilePath: escaped, ...(appName(args) ? { applicationName: appName(args) } : {}), action: args.action },
        run: (gateB64) => executor.executeScript(scriptManager.prepareScriptWithHelpers(
          'start_stop_application',
          { PROJECT_FILE_PATH: escaped, APPLICATION_NAME: appName(args), APP_ACTION: args.action, GATE_B64: gateB64 },
          GATED_HELPERS
        )),
        finish: (result) => {
          if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return { text: failureText(result), isError: true };
          const after = result.output.match(/^State After: (.+)$/m)?.[1]?.trim() ?? 'unknown';
          return { text: `Application ${args.action} executed for ${args.projectFilePath}. State: ${after}.`, isError: false, after: { state: after } };
        },
      });
    }
  );

  gatedTool(
    'create_boot_application',
    'Save the code running on the PLC as its boot application (what starts after a restart). Gated. Refused if the project differs, unless fromPlcCode.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      applicationName: zApplicationName,
      fromPlcCode: z.boolean().optional().describe(
        "Default false: refused when the project code differs from the PLC code or cannot be compared (the boot application always holds the code running on the PLC). " +
        "true: save the PLC code anyway. To make the project code the boot application, use download_to_device."
      ),
    },
    async (args: { projectFilePath: string; applicationName?: string; fromPlcCode?: boolean }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const fromPlc = args.fromPlcCode === true;
      return runGated({
        tool: 'create_boot_application', projectFilePath: args.projectFilePath,
        params: { projectFilePath: escaped, ...(appName(args) ? { applicationName: appName(args) } : {}), fromPlcCode: fromPlc },
        run: (gateB64) => executor.executeScript(scriptManager.prepareScriptWithHelpers(
          'create_boot_application',
          { PROJECT_FILE_PATH: escaped, APPLICATION_NAME: appName(args), FROM_PLC_CODE: fromPlc ? 'true' : 'false', GATE_B64: gateB64 },
          GATED_HELPERS
        ), 120_000),
        finish: (result) => {
          if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return { text: failureText(result), isError: true };
          const boot = result.output.match(/^Boot application: (.+)$/m)?.[1]?.trim() ?? 'created';
          const after = result.output.match(/^State After: (.+)$/m)?.[1]?.trim() ?? 'unknown';
          return { text: `Boot application ${boot}. It starts after a restart of the PLC. Application state: ${after}.`, isError: false, after: { bootApplication: boot, state: after } };
        },
      });
    }
  );

  gatedTool(
    'reset_application',
    'Reset the application (warm or cold). Stops it and re-initialises variables. Needs confirmation.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      applicationName: zApplicationName,
      mode: z.enum(['warm', 'cold']).describe(
        "warm: RETAIN and PERSISTENT kept. cold: RETAIN lost, PERSISTENT kept. Both re-initialise the other variables, " +
        "remove every force and leave the application stopped (start it with start_stop_application)."
      ),
    },
    async (args: { projectFilePath: string; applicationName?: string; mode: 'warm' | 'cold' }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      return runGated({
        tool: 'reset_application', projectFilePath: args.projectFilePath,
        params: { projectFilePath: escaped, ...(appName(args) ? { applicationName: appName(args) } : {}), mode: args.mode },
        run: (gateB64) => executor.executeScript(scriptManager.prepareScriptWithHelpers(
          'reset_application',
          { PROJECT_FILE_PATH: escaped, APPLICATION_NAME: appName(args), RESET_MODE: args.mode, GATE_B64: gateB64 },
          GATED_HELPERS
        )),
        finish: (result) => {
          if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return { text: failureText(result), isError: true };
          return resetFinish(args.mode, result.output);
        },
      });
    }
  );

  s.tool(
    'read_device_log',
    'Read PLC log entries (newest first), filtered by severity, component or text. Read-only. Connect first.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      applicationName: zApplicationName,
      logger: z.string().min(1).optional().describe("Logger name (default: PlcLog, the runtime log). An unknown name returns the available names."),
      limit: z.number().int().min(1).max(200).optional().describe(`Maximum entries returned after filtering (default ${DEFAULT_LIMIT}).`),
      minSeverity: z.enum(SEVERITIES).optional().describe(`Lowest severity returned (default ${DEFAULT_MIN_SEVERITY}).`),
      component: z.string().optional().describe("Case-insensitive substring of the component name, e.g. 'CmpApp'."),
      contains: z.string().optional().describe("Case-insensitive substring of the entry text."),
    },
    { readOnlyHint: true },
    async (args: { projectFilePath: string; applicationName?: string; logger?: string } & LogQuery) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const result = await executor.executeScript(scriptManager.prepareScriptWithHelpers(
        'read_device_log',
        { PROJECT_FILE_PATH: escaped, APPLICATION_NAME: appName(args), LOGGER_NAME: args.logger?.trim() ?? '' },
        GATED_HELPERS
      ));
      if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) {
        const refused = /^LOG_ERROR: (.+)$/m.exec(result.output);
        return textResponse(refused ? refused[1].trim() : failureText(result), true);
      }
      const parsed = parseResultJson<RawLog>(result.output);
      if (!parsed.ok) return unreadableResponse(parsed.error, false);
      return textResponse(formatLog(filterLog(parsed.data, args), args), false);
    }
  );

  // ─── Library Management Tools ─────────────────────────────────────────

  s.tool(
    'list_project_libraries',
    'Lists the library references of every Library Manager in the project (application and project level), with namespace and resolved version.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
    },
    async (args: { projectFilePath: string }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const script = scriptManager.prepareScriptWithHelpers(
        'list_project_libraries', { PROJECT_FILE_PATH: escaped }, ['_text_utils', 'ensure_project_open', '_libman_utils']
      );
      const result = await executor.executeScript(script);

      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) {
        return failureResponse(result);
      }

      // Parse libraries JSON
      const libStartMarker = '### LIBRARIES_START ###';
      const libEndMarker = '### LIBRARIES_END ###';
      const startIdx = result.output.indexOf(libStartMarker);
      const endIdx = result.output.indexOf(libEndMarker);

      if (startIdx === -1 || endIdx === -1 || startIdx >= endIdx) {
        return {
          content: [{ type: 'text' as const, text: 'Could not parse libraries output.' }],
          isError: true,
        };
      }

      try {
        const jsonStr = result.output.substring(startIdx + libStartMarker.length, endIdx).trim();
        const parsed: { managers: number; libraries: LibraryReference[] } = JSON.parse(jsonStr);
        return {
          content: [{ type: 'text' as const, text: formatLibraryList(parsed.managers, parsed.libraries) }],
          isError: false,
        };
      } catch {
        return {
          content: [{ type: 'text' as const, text: 'Failed to parse libraries JSON.' }],
          isError: true,
        };
      }
    }
  );

  s.tool(
    'list_device_repository',
    "List device descriptions of the CODESYS Device Repository: name, vendor, device_type, device_id, version (exactly the add_device arguments).",
    {
      vendor: z.string().optional().describe("Optional case-insensitive vendor substring filter (e.g. '3S', 'ifm', 'Beckhoff')."),
      nameContains: z.string().optional().describe("Optional case-insensitive substring filter on the device name."),
      maxResults: z.number().int().positive().optional().describe("Cap on returned entries (default 500)."),
    },
    async (args: { vendor?: string; nameContains?: string; maxResults?: number }) => {
      // No project context needed - this hits the GLOBAL repository on the
      // CODESYS instance. The script doesn't include ensure_project_open or
      // require_project_open in its helper chain.
      const script = scriptManager.prepareScriptWithHelpers(
        'list_device_repository',
        {
          VENDOR_FILTER: args.vendor ?? '',
          NAME_FILTER: args.nameContains ?? '',
          MAX_RESULTS: String(args.maxResults ?? 500),
        },
        ['_text_utils']
      );
      const result = await executor.executeScript(script, 60_000);
      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) return failureResponse(result);
      const parsed = parseResultJson<{
        devices: Array<{ name: string | null; vendor: string | null; device_type: number; device_id: string; version: string; description: string | null; order_number: string | null; categories: number[] }>;
        count: number;
        truncated: boolean;
        total_in_repo: number;
        unreadable_entries: number;
      }>(result.output);
      if (!parsed.ok) return unreadableResponse(parsed.error, false);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(parsed.data, null, 2) }],
        isError: false,
      };
    }
  );

  s.tool(
    'map_io_channel',
    "Bind (or clear) a fieldbus I/O channel to a global variable symbol. Use inspect_device_node first to discover the channel layout.",
    {
      projectFilePath: z.string().describe("Path to the project file."),
      devicePath: z.string().min(1).describe("Path to the device node (e.g. 'Device/Ethernet/EIP_Adapter')."),
      channelPath: z.string().min(1).describe("Channel address relative to the device. Either a name path ('Inputs/Byte 0/Bit 3') or numeric indices ('0/3')."),
      variableName: z.string().optional().describe("Global variable to bind (e.g. 'GVL.bSensor', 'PLC_PRG.xMotor'). Required unless clearBinding is true."),
      clearBinding: z.boolean().optional().describe("If true, remove the existing binding instead of setting one. variableName is ignored."),
    },
    async (args: {
      projectFilePath: string;
      devicePath: string;
      channelPath: string;
      variableName?: string;
      clearBinding?: boolean;
    }) => {
      const escProj = resolvePath(args.projectFilePath, workspaceDir);
      const sanDev = sanitizePouPath(args.devicePath);
      const script = scriptManager.prepareScriptWithHelpers(
        'map_io_channel',
        {
          PROJECT_FILE_PATH: escProj,
          DEVICE_PATH: sanDev,
          CHANNEL_PATH: args.channelPath,
          VARIABLE_NAME: args.variableName ?? '',
          CLEAR_BINDING: args.clearBinding ? '1' : '0',
        },
        ['_text_utils', 'ensure_project_open', 'find_object_by_path']
      );
      const result = await executor.executeScript(script, 30_000);
      return formatToolResponse(
        result,
        args.clearBinding
          ? `Cleared I/O channel binding at '${sanDev}/${args.channelPath}'. Project saved.`
          : `Bound '${sanDev}/${args.channelPath}' -> ${args.variableName}. Project saved.`
      );
    }
  );

  s.tool(
    'inspect_device_node',
    'Read-only introspection of a device node: descriptor metadata, parameter list with current values, child sub-devices. Pair with set_device_parameter to discover writable IDs.',
    {
      projectFilePath: z.string().describe("Path to the project file (must be the currently-open project)."),
      devicePath: z.string().min(1).describe("Path to the device node, e.g. 'Device' for the PLC root, 'Device/Ethernet/EIP_Adapter' for a fieldbus adapter."),
    },
    async (args: { projectFilePath: string; devicePath: string }) => {
      const escProj = resolvePath(args.projectFilePath, workspaceDir);
      const sanDev = sanitizePouPath(args.devicePath);
      const script = scriptManager.prepareScriptWithHelpers(
        'inspect_device_node',
        { PROJECT_FILE_PATH: escProj, DEVICE_PATH: sanDev },
        ['_text_utils', 'require_project_open', 'find_object_by_path']
      );
      const result = await executor.executeScript(script, 30_000);
      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) return failureResponse(result);
      const parsed = parseResultJson(result.output);
      if (!parsed.ok) return unreadableResponse(parsed.error, false);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(parsed.data, null, 2) }],
        isError: false,
      };
    }
  );

  s.tool(
    'add_device',
    'Add a device under a parent device: deviceType (int), deviceId (string, e.g. "0000 0002") and exact version as in the device repository. Saves the project.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      parentDevicePath: z.string().min(1).describe("Path to the parent device in the project tree, e.g. 'Device' for the root PLC, 'Device/Ethernet' for a fieldbus master."),
      deviceName: z.string().min(1).describe("Name for the new device node (must be a valid CODESYS object name)."),
      deviceType: z.number().int().describe("CODESYS device type (integer, e.g. 110 for Ethernet)."),
      deviceId: z.string().trim().min(1).describe("Device identification string exactly as in the device repository, e.g. '0000 0002' (not a number)."),
      version: z.string().trim().min(1).describe("Exact device version from the device repository (e.g. '4.2.0.0')."),
    },
    async (args: {
      projectFilePath: string;
      parentDevicePath: string;
      deviceName: string;
      deviceType: number;
      deviceId: string;
      version: string;
    }) => {
      const escProj = resolvePath(args.projectFilePath, workspaceDir);
      const sanParent = sanitizePouPath(args.parentDevicePath);
      const script = scriptManager.prepareScriptWithHelpers(
        'add_device',
        {
          PROJECT_FILE_PATH: escProj,
          PARENT_DEVICE_PATH: sanParent,
          DEVICE_NAME: args.deviceName.trim(),
          DEVICE_TYPE: String(args.deviceType),
          DEVICE_ID: args.deviceId,
          DEVICE_VERSION: args.version,
        },
        ['_text_utils', 'ensure_project_open', 'find_object_by_path']
      );
      const result = await executor.executeScript(script, 60_000);
      return formatToolResponse(
        result,
        `Device '${args.deviceName}' added under '${sanParent}' in ${args.projectFilePath}. Project saved.`
      );
    }
  );

  s.tool(
    'set_device_parameter',
    'EXPERIMENTAL. Set a parameter value on a device. Use inspect_device_node first to find writable IDs. Many fieldbus parameters are GUI-only; this tool returns a clear error in that case.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      devicePath: z.string().min(1).describe("Path to the device in the project tree, e.g. 'Device/Ethernet/EIP_Adapter_X'."),
      parameterId: z.union([z.number().int(), z.string().min(1)]).describe("Parameter id (numeric for most CODESYS device descriptors; string accepted as a fallback)."),
      value: z.string().describe("Value to write. Use the type-appropriate textual representation (e.g. '192.0.2.10' for IP, 'TRUE' for BOOL, '42' for INT)."),
    },
    async (args: {
      projectFilePath: string;
      devicePath: string;
      parameterId: number | string;
      value: string;
    }) => {
      const escProj = resolvePath(args.projectFilePath, workspaceDir);
      const sanDev = sanitizePouPath(args.devicePath);
      const script = scriptManager.prepareScriptWithHelpers(
        'set_device_parameter',
        {
          PROJECT_FILE_PATH: escProj,
          DEVICE_PATH: sanDev,
          PARAMETER_ID: String(args.parameterId),
          VALUE: args.value,
        },
        ['_text_utils', 'ensure_project_open', 'find_object_by_path']
      );
      const result = await executor.executeScript(script, 30_000);
      return formatToolResponse(
        result,
        `Parameter ${args.parameterId} on '${sanDev}' set to '${args.value}'. Project saved.`
      );
    }
  );

  s.tool(
    'find_references',
    'Find every word-boundary reference to a symbol (\\bsymbol\\b) across textual POU/Method/Property/DUT/GVL bodies. Wraps search_code. Comments and string literals are not excluded.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      symbol: z.string().min(1).describe("Identifier to find references to (e.g. 'GVL_Cameras', 'fbParser1')."),
      caseSensitive: z.boolean().optional().describe("If true (default), match case-sensitively per IEC 61131-3 conventions."),
      maxHits: z.number().int().positive().optional().describe("Cap on returned hits (default 1000)."),
    },
    async (args: {
      projectFilePath: string;
      symbol: string;
      caseSensitive?: boolean;
      maxHits?: number;
    }) => {
      // Word-boundary regex - escape any regex metacharacters that might
      // appear in the symbol (defensive: IEC identifiers can't contain them,
      // but a malformed input shouldn't blow up the search).
      const escaped = args.symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = `\\b${escaped}\\b`;
      const escProj = resolvePath(args.projectFilePath, workspaceDir);
      const script = scriptManager.prepareScriptWithHelpers(
        'search_code',
        {
          PROJECT_FILE_PATH: escProj,
          PATTERN: pattern,
          USE_REGEX: '1',
          CASE_SENSITIVE: (args.caseSensitive ?? true) ? '1' : '0',
          INCLUDE_DECL: '1',
          INCLUDE_IMPL: '1',
          MAX_HITS: String(args.maxHits ?? 1000),
        },
        ['_text_utils', 'ensure_project_open']
      );
      const result = await executor.executeScript(script, 120_000);
      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) return failureResponse(result);
      const parsed = parseResultJson<{
        hits: Array<{ path: string; section: string; line: number; col: number; text: string }>;
        count: number;
        truncated: boolean;
      }>(result.output);
      if (!parsed.ok) return unreadableResponse(parsed.error, false);
      const { hits, count, truncated } = parsed.data;
      if (count === 0) {
        return {
          content: [{ type: 'text' as const, text: `No references to '${args.symbol}' found.` }],
          isError: false,
        };
      }
      const lines = hits.map(h => `${h.path}:${h.line}:${h.col} (${h.section}) ${h.text.trim()}`);
      const header = `${count} reference(s) to '${args.symbol}'${truncated ? ' (truncated)' : ''}:`;
      return {
        content: [{ type: 'text' as const, text: `${header}\n${lines.join('\n')}` }],
        isError: false,
      };
    }
  );

  s.tool(
    'rename_symbol',
    'Best-effort word-boundary textual rename across textual POU/Method/Property/DUT/GVL bodies. Defaults to dryRun=true. Does not rename the project object node (use rename_object) or graphical bodies.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      oldName: z.string().min(1).describe("Existing symbol name."),
      newName: z.string().min(1).describe("Replacement name."),
      dryRun: z.boolean().optional().describe("If true (default), report matches without writing. Set false to apply."),
      includeDeclaration: z.boolean().optional().describe("If true (default), rewrite declaration sections."),
      includeImplementation: z.boolean().optional().describe("If true (default), rewrite implementation sections."),
    },
    async (args: {
      projectFilePath: string;
      oldName: string;
      newName: string;
      dryRun?: boolean;
      includeDeclaration?: boolean;
      includeImplementation?: boolean;
    }) => {
      const escProj = resolvePath(args.projectFilePath, workspaceDir);
      const dry = args.dryRun ?? true;
      const script = scriptManager.prepareScriptWithHelpers(
        'rename_symbol',
        {
          PROJECT_FILE_PATH: escProj,
          OLD_NAME: args.oldName,
          NEW_NAME: args.newName,
          DRY_RUN: dry ? '1' : '0',
          INCLUDE_DECL: (args.includeDeclaration ?? true) ? '1' : '0',
          INCLUDE_IMPL: (args.includeImplementation ?? true) ? '1' : '0',
        },
        ['_text_utils', 'ensure_project_open']
      );
      const result = await executor.executeScript(script, 120_000);
      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) return failureResponse(result);
      const parsed = parseResultJson<{
        old_name: string;
        new_name: string;
        dry_run: boolean;
        changes: Array<{ path: string; section: string; match_count: number; applied: boolean }>;
        total_matches: number;
        applied_count: number;
      }>(result.output);
      if (!parsed.ok) return unreadableResponse(parsed.error, !dry);
      const { dry_run, total_matches, applied_count, changes } = parsed.data;
      if (total_matches === 0) {
        return {
          content: [{ type: 'text' as const, text: `No matches for '${args.oldName}'; nothing renamed.` }],
          isError: false,
        };
      }
      const summary = changes.map(c =>
        `${c.path} [${c.section}]: ${c.match_count} match(es)${dry_run ? '' : c.applied ? ' (applied)' : ' (NOT applied)'}`
      );
      const header = dry_run
        ? `DRY RUN: ${total_matches} match(es) of '${args.oldName}' -> '${args.newName}' across ${changes.length} section(s). Re-run with dryRun=false to apply.`
        : `Applied ${total_matches} replacement(s) of '${args.oldName}' -> '${args.newName}' across ${applied_count} section(s). Project saved.`;
      return {
        content: [{ type: 'text' as const, text: `${header}\n${summary.join('\n')}` }],
        isError: false,
      };
    }
  );

  s.tool(
    'monitor_variables',
    "Sample one or more PLC variables at a fixed interval over a bounded duration; returns the timeseries. Blocks the CODESYS UI thread (capped at 60s).",
    {
      projectFilePath: z.string().describe("Path to the project file."),
      applicationName: zApplicationName,
      variablePaths: z.array(z.string().min(1)).min(1).describe("List of variable paths to sample (e.g. ['PLC_PRG.x', 'GVL.nCounter'])."),
      durationMs: z.number().int().positive().describe("Total sampling duration in ms. Capped at 60000."),
      intervalMs: z.number().int().positive().describe("Sample interval in ms. Floor 10ms."),
    },
    { readOnlyHint: true },
    async (args: {
      projectFilePath: string;
      applicationName?: string;
      variablePaths: string[];
      durationMs: number;
      intervalMs: number;
    }) => {
      // Clamp here so TS-side timeouts and the script-side cap stay consistent
      // (the script also clamps to 60000 defensively, but a caller asking for
      // 120000 deserves a fast fail-and-warn rather than silent truncation).
      const clampedDuration = Math.min(args.durationMs, 60_000);
      const clampedInterval = Math.max(args.intervalMs, 10);
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const script = scriptManager.prepareScriptWithHelpers(
        'monitor_variables',
        {
          PROJECT_FILE_PATH: escaped,
          APPLICATION_NAME: appName(args),
          VARIABLES_JSON: JSON.stringify(args.variablePaths),
          DURATION_MS: String(clampedDuration),
          INTERVAL_MS: String(clampedInterval),
        },
        ['_text_utils', 'ensure_project_open', '_app_select', 'ensure_online_connection']
      );
      // Per-call timeout = clamped duration + 30s headroom for connect/return.
      const callTimeoutMs = clampedDuration + 30_000;
      const result = await executor.executeScript(script, callTimeoutMs);
      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) return failureResponse(result);
      const parsed = parseResultJson<{
        variables: string[];
        sample_count: number;
        duration_ms_requested: number;
        duration_ms_actual: number;
        interval_ms: number;
        application: string;
        samples: Array<{ t_ms: number; values: Record<string, string | null> }>;
      }>(result.output);
      if (!parsed.ok) return unreadableResponse(parsed.error, false);
      // Caller wants the full timeseries - return it as JSON in the message
      // body (not summarised) so plotting tools downstream can parse it.
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify(parsed.data, null, 2),
        }],
        isError: false,
      };
    }
  );

  s.tool(
    'create_project_archive',
    'Saves the currently-open project as a .projectarchive. Read-only with respect to the project itself - the project must already be open (this tool will not switch projects). Output path may be absolute or relative to the workspace.',
    {
      projectFilePath: z.string().describe("Path to the project file (must be the currently-open project)."),
      outputPath: z.string().min(1).describe("Output .projectarchive path (absolute or workspace-relative)."),
      comment: z.string().optional().describe("Optional comment embedded in the archive metadata."),
      includeLibraries: z.boolean().optional().describe("If true (default), include referenced library sources in the archive."),
      includeCompiledLibraries: z.boolean().optional().describe("If true (default), include compiled library binaries. Set false to keep archives small for plain-text version control."),
    },
    async (args: {
      projectFilePath: string;
      outputPath: string;
      comment?: string;
      includeLibraries?: boolean;
      includeCompiledLibraries?: boolean;
    }) => {
      const escProj = resolvePath(args.projectFilePath, workspaceDir);
      const escOut = resolvePath(args.outputPath, workspaceDir);
      const script = scriptManager.prepareScriptWithHelpers(
        'create_project_archive',
        {
          PROJECT_FILE_PATH: escProj,
          ARCHIVE_PATH: escOut,
          COMMENT: args.comment ?? '',
          INCLUDE_LIBRARIES: (args.includeLibraries ?? true) ? '1' : '0',
          INCLUDE_COMPILED: (args.includeCompiledLibraries ?? true) ? '1' : '0',
        },
        ['_text_utils', 'require_project_open']
      );
      const result = await executor.executeScript(script, 120_000);
      const success = result.success && result.output.includes('SCRIPT_SUCCESS');
      if (!success) return failureResponse(result);
      const parsed = parseResultJson<{ archive_path: string; size_bytes: number; comment: string | null }>(result.output);
      if (!parsed.ok) return unreadableResponse(parsed.error, true);
      const sizeKb = Math.round(parsed.data.size_bytes / 1024);
      return {
        content: [{
          type: 'text' as const,
          text: `Archive saved to ${parsed.data.archive_path} (${sizeKb} KB).${parsed.data.comment ? ` Comment: "${parsed.data.comment}".` : ''}`,
        }],
        isError: false,
      };
    }
  );

  s.tool(
    'add_library',
    "Adds an installed library to a Library Manager: by default the active application's, or libraryManagerPath. Saves project.",
    {
      projectFilePath: z.string().describe("Path to the project file."),
      libraryName: z.string().describe("Library in Library Manager form, e.g. 'Standard, * (System)' or 'Util, 3.5.16.0 (3S - Smart Software Solutions GmbH)'."),
      libraryManagerPath: z.string().optional().describe(
        "Target Library Manager: its path ('Application/Library Manager'), its owner ('Application'), or '(project)' for the project-level one. Default: the active application's."
      ),
    },
    async (args: { projectFilePath: string; libraryName: string; libraryManagerPath?: string }) => {
      const escaped = resolvePath(args.projectFilePath, workspaceDir);
      const lmPath = (args.libraryManagerPath ?? '').trim();
      const script = scriptManager.prepareScriptWithHelpers(
        'add_library',
        {
          PROJECT_FILE_PATH: escaped,
          LIBRARY_NAME: args.libraryName.trim(),
          LIBRARY_MANAGER_PATH: lmPath.toLowerCase() === '(project)' ? '(project)' : sanitizePouPath(lmPath),
        },
        ['_text_utils', 'ensure_project_open', 'find_object_by_path', '_libman_utils']
      );
      const result = await executor.executeScript(script);
      const where = result.output.match(/^Library Manager: (.+)$/m)?.[1]?.trim();
      return formatToolResponse(
        result,
        `Library '${args.libraryName}' added to the Library Manager of ${where ?? 'the project'} in ${args.projectFilePath}. Project saved.`
      );
    }
  );

  s.tool(
    'remove_library',
    'Remove a library reference from a Library Manager. Name as shown by list_project_libraries. Run compile_project afterwards.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      libraryName: z.string().min(1).describe("Reference name as list_project_libraries shows it (e.g. 'Util', '#Standard'), its placeholder name or resolved title."),
      libraryManagerPath: z.string().optional().describe("Same as add_library: Library Manager path, its owner, or '(project)'. Default: the active application's."),
      dryRun: z.boolean().optional().describe("Only resolve the reference, change nothing (default false)."),
    },
    async (args: { projectFilePath: string; libraryName: string; libraryManagerPath?: string; dryRun?: boolean }) => {
      const lmPath = (args.libraryManagerPath ?? '').trim();
      const script = scriptManager.prepareScriptWithHelpers(
        'remove_library',
        {
          PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir),
          LIBRARY_NAME: args.libraryName.trim(),
          LIBRARY_MANAGER_PATH: lmPath.toLowerCase() === '(project)' ? '(project)' : sanitizePouPath(lmPath),
          DRY_RUN: args.dryRun ? '1' : '0',
        },
        ['_text_utils', 'ensure_project_open', 'find_object_by_path', '_libman_utils']
      );
      const result = await executor.executeScript(script);
      if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return failureResponse(result);
      const parsed = parseResultJson<{ libraryManager: string; removed: string; dryRun: boolean }>(result.output);
      if (!parsed.ok) return unreadableResponse(parsed.error, !args.dryRun);
      const d = parsed.data;
      const text = d.dryRun
        ? `Dry run: reference '${d.removed}' found in the Library Manager of ${d.libraryManager}; nothing changed.`
        : `Reference '${d.removed}' removed from the Library Manager of ${d.libraryManager}. Project saved. Compile recommended.`;
      return { content: [{ type: 'text' as const, text }], isError: false };
    }
  );

  s.tool(
    'search_libraries',
    'Search the libraries loaded for the project (default) or all installed libraries for a library, FB, function or type by name.',
    {
      projectFilePath: z.string().describe("Path to the project file (must be the open project for scope 'referenced')."),
      query: z.string().min(1).describe("Part of a library or element name, case-insensitive, e.g. 'TON', 'blink', 'CAA'."),
      scope: z.enum(['referenced', 'installed']).optional().describe("referenced (default): libraries of the project incl. dependencies, with signatures. installed: newest version of every installed library, names and comments only (~6 s)."),
      kind: z.enum(['library', 'element', 'both']).optional().describe("What to search (default both)."),
      includeHidden: z.boolean().optional().describe("Also list elements marked {attribute 'hide'} (default false)."),
      maxResults: z.number().int().min(1).max(500).optional().describe("Hits per group to return (default 50)."),
    },
    async (args: { projectFilePath: string; query: string; scope?: 'referenced' | 'installed'; kind?: 'library' | 'element' | 'both'; includeHidden?: boolean; maxResults?: number }) => {
      const script = scriptManager.prepareScriptWithHelpers(
        'search_libraries',
        {
          PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir),
          PAYLOAD_B64: encodePayload({ query: args.query, scope: args.scope ?? 'referenced', kind: args.kind ?? 'both', includeHidden: args.includeHidden ?? false, limit: 2000 }),
        },
        ['_text_utils', 'require_project_open', '_pou_text_utils', '_lib_utils']
      );
      const result = await executor.executeScript(script, args.scope === 'installed' ? 120_000 : undefined);
      if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return failureResponse(result);
      const parsed = parseResultJson<SearchResult>(result.output);
      if (!parsed.ok) return { content: [{ type: 'text' as const, text: `${unreadableResultText(parsed.error, false)}` }], isError: true };
      return { content: [{ type: 'text' as const, text: formatSearch(parsed.data, args.maxResults ?? 50) }], isError: false };
    }
  );

  s.tool(
    'get_library_info',
    'Overview of a library (its POUs and types) or the documentation, inputs, outputs and members of one element, e.g. TON in Standard.',
    {
      projectFilePath: z.string().describe("Path to the project file (must be the open project)."),
      libraryName: z.string().min(1).describe("Library title, full name or namespace: 'Standard', 'Standard, 3.5.18.0 (System)', 'Util'."),
      element: z.string().optional().describe("Element name (FB, function, type), e.g. 'TON'. Omitted: list of the library's elements."),
      includeHidden: z.boolean().optional().describe("Also show hidden elements and internal variables (default false)."),
    },
    async (args: { projectFilePath: string; libraryName: string; element?: string; includeHidden?: boolean }) => {
      const script = scriptManager.prepareScriptWithHelpers(
        'library_info',
        {
          PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir),
          PAYLOAD_B64: encodePayload({ libraryName: args.libraryName, element: args.element ?? '', includeHidden: args.includeHidden ?? false }),
        },
        ['_text_utils', 'require_project_open', '_pou_text_utils', '_lib_utils']
      );
      const result = await executor.executeScript(script, 120_000);
      if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return failureResponse(result);
      const parsed = parseResultJson<LibraryInfoResult>(result.output);
      if (!parsed.ok) return { content: [{ type: 'text' as const, text: `${unreadableResultText(parsed.error, false)}` }], isError: true };
      return { content: [{ type: 'text' as const, text: formatLibraryInfo(parsed.data, args.includeHidden ?? false) }], isError: false };
    }
  );

  s.tool(
    'list_tasks',
    'List the task configuration of an application: tasks with kind, interval, priority and the programs they call, in call order.',
    {
      projectFilePath: z.string().describe("Path to the project file (must be the open project)."),
      applicationPath: z.string().optional().describe("Application path, e.g. 'Device/Plc Logic/Application'. Default: the active application."),
    },
    async (args: { projectFilePath: string; applicationPath?: string }) => {
      const script = scriptManager.prepareScriptWithHelpers(
        'list_tasks',
        {
          PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir),
          APPLICATION_PATH: args.applicationPath ? sanitizePouPath(args.applicationPath) : '',
        },
        ['_text_utils', 'require_project_open', 'find_object_by_path', '_task_utils']
      );
      const result = await executor.executeScript(script);
      if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return failureResponse(result);
      const parsed = parseResultJson<TaskListResult>(result.output);
      if (!parsed.ok) return { content: [{ type: 'text' as const, text: `${unreadableResultText(parsed.error, false)}` }], isError: true };
      return { content: [{ type: 'text' as const, text: formatTaskList(parsed.data) }], isError: false };
    }
  );

  s.tool(
    'configure_task',
    'Create a task or change its kind, interval, priority and program calls (add/remove). Validates that called POUs are Programs.',
    {
      projectFilePath: z.string().describe("Path to the project file."),
      applicationPath: z.string().optional().describe("Application path. Default: the active application."),
      taskName: z.string().min(1).describe("Task name, e.g. 'MainTask'."),
      create: z.boolean().optional().describe("Create the task (and the Task Configuration if missing). Error if it exists."),
      kind: z.enum(['Cyclic', 'Freewheeling', 'Event', 'ExternalEvent', 'Status']).optional().describe("Task type (KindOfTask)."),
      interval: z.string().optional().describe("Cycle time as IEC literal, e.g. 't#20ms' (Cyclic only)."),
      priority: z.number().int().min(0).max(31).optional().describe("Priority 0 (highest) .. 31."),
      event: z.string().optional().describe("BOOL variable that triggers an Event / Status task."),
      addPous: z.array(z.string().min(1)).optional().describe("Programs to call, appended in this order (names or paths)."),
      removePous: z.array(z.string().min(1)).optional().describe("Program calls to remove."),
      position: z.number().int().min(0).optional().describe("Insert index for addPous (0 = first call). Default: append."),
      dryRun: z.boolean().optional().describe("Validate and show the planned task without changing it (default false)."),
    },
    async (args: {
      projectFilePath: string; applicationPath?: string; taskName: string; create?: boolean; kind?: string;
      interval?: string; priority?: number; event?: string; addPous?: string[]; removePous?: string[];
      position?: number; dryRun?: boolean;
    }) => {
      const payload: ConfigureTaskPayload = {
        applicationPath: args.applicationPath ? sanitizePouPath(args.applicationPath) : '',
        taskName: args.taskName.trim(),
        create: args.create ?? false,
        kind: args.kind,
        interval: args.interval?.trim(),
        priority: args.priority,
        event: args.event?.trim(),
        addPous: (args.addPous ?? []).map((x) => x.trim()),
        removePous: (args.removePous ?? []).map((x) => x.trim()),
        position: args.position,
        dryRun: args.dryRun ?? false,
      };
      const invalid = validateConfigureTask(payload);
      if (invalid) return { content: [{ type: 'text' as const, text: `Error: ${invalid}` }], isError: true };
      const script = scriptManager.prepareScriptWithHelpers(
        'configure_task',
        { PROJECT_FILE_PATH: resolvePath(args.projectFilePath, workspaceDir), PAYLOAD_B64: encodePayload(payload) },
        ['_text_utils', 'ensure_project_open', 'find_object_by_path', '_pou_text_utils', '_task_utils']
      );
      const result = await executor.executeScript(script);
      if (!(result.success && result.output.includes('SCRIPT_SUCCESS'))) return failureResponse(result);
      const parsed = parseResultJson<ConfigureTaskResult>(result.output);
      if (!parsed.ok) return unreadableResponse(parsed.error, !args.dryRun);
      return { content: [{ type: 'text' as const, text: formatConfigureTaskResult(parsed.data) }], isError: false };
    }
  );

  // ─── Resources ───────────────────────────────────────────────────────

  // Static guides written for this server (src/resources, copied to dist/resources).
  for (const [id, file, title] of [
    ['guide-st-dialect', 'st-dialect.md', 'CODESYS ST dialect and frequent compiler errors'],
    ['guide-workflow', 'workflow.md', 'Which tool for which change, recommended order'],
  ] as const) {
    const uriStr = `codesys://guide/${file.replace(/\.md$/, '')}`;
    server.resource(id, uriStr, { description: title, mimeType: 'text/markdown' }, async (uri) => {
      const text = fs.readFileSync(path.join(__dirname, 'resources', file), 'utf8');
      return { contents: [{ uri: uri.href, text, mimeType: 'text/markdown' }] };
    });
  }

  server.resource(
    'project-status',
    'codesys://project/status',
    async (uri) => {
      try {
        const script = scriptManager.loadTemplate('check_status');
        const result = await executor.executeScript(script);

        const outputLines = result.output.split(/[\r\n]+/).filter((l) => l.trim());
        const statusData: Record<string, string> = {};
        outputLines.forEach((line) => {
          const match = line.match(/^([^:]+):\s*(.*)$/);
          if (match) statusData[match[1].trim()] = match[2].trim();
        });

        const statusText = [
          'CODESYS Status:',
          ` - Scripting OK: ${statusData['Scripting OK'] ?? 'Unknown'}`,
          ` - Project Open: ${statusData['Project Open'] ?? 'Unknown'}`,
          ` - Project Name: ${statusData['Project Name'] ?? 'Unknown'}`,
          ` - Project Path: ${statusData['Project Path'] ?? 'N/A'}`,
        ].join('\n');

        const isError =
          !result.success ||
          statusData['Scripting OK']?.toLowerCase() !== 'true';

        return {
          contents: [{ uri: uri.href, text: statusText, contentType: 'text/plain' }],
          isError,
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          contents: [{ uri: uri.href, text: `Failed status check: ${msg}`, contentType: 'text/plain' }],
          isError: true,
        };
      }
    }
  );

  const projectStructureTemplate = new ResourceTemplate(
    'codesys://project/{+project_path}/structure',
    { list: undefined }
  );

  server.resource(
    'project-structure',
    projectStructureTemplate,
    async (uri, params) => {
      const projectPath = params.project_path as string;
      if (!projectPath) {
        return {
          contents: [{ uri: uri.href, text: 'Error: Project path missing.', contentType: 'text/plain' }],
          isError: true,
        };
      }
      try {
        const escaped = resolvePath(projectPath, workspaceDir);
        // Resource handler - require_project_open refuses to switch projects.
        const script = scriptManager.prepareScriptWithHelpers(
          'get_project_structure', { PROJECT_FILE_PATH: escaped }, ['_text_utils', 'require_project_open']
        );
        const result = await executor.executeScript(script);

        let structureText = `Error retrieving structure.\n\n${result.output}`;
        let isError = !result.success;

        if (result.success && result.output.includes('SCRIPT_SUCCESS')) {
          const startMarker = '--- PROJECT STRUCTURE START ---';
          const endMarker = '--- PROJECT STRUCTURE END ---';
          const startIdx = result.output.indexOf(startMarker);
          const endIdx = result.output.indexOf(endMarker);
          if (startIdx !== -1 && endIdx !== -1 && startIdx < endIdx) {
            structureText = result.output
              .substring(startIdx + startMarker.length, endIdx)
              .replace(/\\n/g, '\n')
              .trim();
          } else {
            structureText = `Could not parse structure markers.\n\nOutput:\n${result.output}`;
            isError = true;
          }
        }

        return {
          contents: [{ uri: uri.href, text: structureText, contentType: 'text/plain' }],
          isError,
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          contents: [{ uri: uri.href, text: `Failed: ${msg}`, contentType: 'text/plain' }],
          isError: true,
        };
      }
    }
  );

  const pouCodeTemplate = new ResourceTemplate(
    'codesys://project/{+project_path}/pou/{+pou_path}/code',
    { list: undefined }
  );

  server.resource(
    'pou-code',
    pouCodeTemplate,
    async (uri, params) => {
      const projectPath = params.project_path as string;
      const pouPath = params.pou_path as string;
      if (!projectPath || !pouPath) {
        return {
          contents: [{ uri: uri.href, text: 'Error: Project or POU path missing.', contentType: 'text/plain' }],
          isError: true,
        };
      }
      try {
        const escProjPath = resolvePath(projectPath, workspaceDir);
        const sanPouPath = sanitizePouPath(pouPath);
        // Resource handler - require_project_open refuses to switch projects.
        const script = scriptManager.prepareScriptWithHelpers(
          'get_pou_code',
          { PROJECT_FILE_PATH: escProjPath, POU_FULL_PATH: sanPouPath },
          ['_text_utils', 'require_project_open', 'find_object_by_path']
        );
        const result = await executor.executeScript(script);

        let codeText = `Error retrieving code.\n\n${result.output}`;
        let isError = !result.success;

        if (result.success && result.output.includes('SCRIPT_SUCCESS')) {
          const declStart = '### POU DECLARATION START ###';
          const declEnd = '### POU DECLARATION END ###';
          const implStart = '### POU IMPLEMENTATION START ###';
          const implEnd = '### POU IMPLEMENTATION END ###';

          let declaration = '/* Declaration not found */';
          let implementation = '/* Implementation not found */';

          const ds = result.output.indexOf(declStart);
          const de = result.output.indexOf(declEnd);
          if (ds !== -1 && de !== -1 && ds < de) {
            declaration = result.output.substring(ds + declStart.length, de).replace(/\\n/g, '\n').trim();
          }

          const is_ = result.output.indexOf(implStart);
          const ie = result.output.indexOf(implEnd);
          if (is_ !== -1 && ie !== -1 && is_ < ie) {
            implementation = result.output.substring(is_ + implStart.length, ie).replace(/\\n/g, '\n').trim();
          }

          codeText = `// ----- Declaration -----\n${declaration}\n\n// ----- Implementation -----\n${implementation}`;
        }

        return {
          contents: [{ uri: uri.href, text: codeText, contentType: 'text/plain' }],
          isError,
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          contents: [{ uri: uri.href, text: `Failed: ${msg}`, contentType: 'text/plain' }],
          isError: true,
        };
      }
    }
  );

  // ─── Connect ─────────────────────────────────────────────────────────
  // Connect transport BEFORE auto-launching CODESYS so the MCP `initialize`
  // handshake answers immediately (Claude Code's probe times out fast).

  const transport = new StdioServerTransport();
  serverLog.info('Connecting MCP server via stdio...');
  await server.connect(transport);
  serverLog.info('MCP Server connected and listening.');

  // ─── Background auto-launch (do not await) ───────────────────────────

  if (launcher && config.autoLaunch) {
    serverLog.info('Auto-launching CODESYS in the background...');
    startPersistentInBackground();
  } else if (launcher && config.lazyLaunch) {
    serverLog.info('Lazy launch: CODESYS starts on the first tool call that needs it.');
    executor.setLazyStarter(startPersistentInBackground);
  }

  // ─── Graceful Shutdown ───────────────────────────────────────────────

  // The server stops by itself (spec 2.1, probe L3): signal, or the client
  // closed stdin (/mcp and exit of Claude Code close stdin first; on Windows
  // the following signal is a hard kill, so stdin is the only notice we get).
  // CODESYS is closed only when nothing is unsaved; otherwise, and with
  // --keep-alive, it stays open and the next server adopts it.
  let stopping = false;
  const shutdown = async (why: string) => {
    if (stopping) return;
    stopping = true;
    serverLog.info(`Server stopping (${why})`);
    if (launcher && !config.keepAlive) {
      try {
        const out = await launcher.shutdown('keep');
        serverLog.info(out.closed ? 'CODESYS closed.' : `CODESYS stays open: ${out.note}`);
      } catch {
        serverLog.warn('Launcher shutdown failed during server stop');
      }
    } else if (launcher) {
      serverLog.info('--keep-alive: CODESYS stays open.');
    }
    process.exit(0);
  };

  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.stdin.on('end', () => { void shutdown('stdin closed'); });
  process.stdin.on('close', () => { void shutdown('stdin closed'); });
  process.on('unhandledRejection', (reason) => {
    serverLog.error(`Unhandled rejection: ${reason}`);
  });
}
