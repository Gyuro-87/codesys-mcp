#!/usr/bin/env node
/**
 * CLI entry point for codesys-mcp.
 */

import { program } from 'commander';
import { startMcpServer } from './server';
import { ServerConfig, ExecutionMode } from './types';
import { detectInstallations, formatDetectReport, resolveCodesys } from './codesys-detect';
import { OnlinePolicy, parsePolicy, parseTrustedTarget } from './online/gate';

let version = '0.1.0';
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const pkg = require('../package.json');
  version = pkg.version;
} catch {
  // ignore
}

program
  .name('codesys-mcp')
  .description('MCP server for CODESYS with persistent UI instance')
  .version(version)
  .option(
    '-p, --codesys-path <path>',
    'Path to CODESYS executable (default: $CODESYS_PATH, else auto-detected)'
  )
  .option(
    '-f, --codesys-profile <profile>',
    'CODESYS profile name (default: $CODESYS_PROFILE, else newest profile of the selected installation)'
  )
  .option(
    '-w, --workspace <dir>',
    'Workspace directory for relative project paths',
    process.cwd()
  )
  .option(
    '-m, --mode <mode>',
    'Execution mode: persistent (UI) or headless (--noUI)',
    'persistent'
  )
  .option('--no-auto-launch', 'Do not auto-launch CODESYS on startup')
  .option('--lazy-launch', 'Launch CODESYS on the first tool call that needs it (implies --no-auto-launch)', false)
  .option('--fallback-headless', 'Persistent mode: run tool calls headless (--noUI) when no persistent instance is available (off by default)', false)
  .option('--enable-eval', 'Register the eval_python tool (arbitrary IronPython in the IDE; development only)', false)
  .option('--online-policy <policy>', 'Gated online tools: confirm (preview + code, default) or read-only (refused); env CODESYS_ONLINE_POLICY')
  .option('--trusted-target <gateway/node>', 'Gateway and node on which gated online actions run without confirmation, e.g. Gateway-1/0001 (gateway on this computer) or Gateway-1@host:port/node; repeatable',
    (v: string, prev: string[]) => [...prev, v], [] as string[])
  .option('--no-client-prompt', 'Do not mark confirm_online_action with _meta anthropic/requiresUserInteraction (rely on your own MCP client ask rules)')
  .option('--keep-alive', 'Keep CODESYS open when the server stops (/mcp, client exit); by default it is closed only when nothing is unsaved', false)
  .option('--kill-existing-codesys', 'Kill any running CODESYS.exe before launching. WARNING: unsaved work in those instances is lost (dev only)', false)
  .option('--timeout <ms>', 'Default command timeout in ms', '60000')
  .option('--verbose', 'Enable verbose logging')
  .option('--debug', 'Enable debug logging (more verbose)')
  .option('--detect', 'Detect installed CODESYS versions and exit')
  .parse(process.argv);

const opts = program.opts();

// Handle --detect flag
if (opts.detect) {
  process.stdout.write(formatDetectReport(detectInstallations()));
  process.exit(0);
} else {
  const resolved = resolveCodesys({
    codesysPath: opts.codesysPath ?? process.env.CODESYS_PATH,
    profileName: opts.codesysProfile ?? process.env.CODESYS_PROFILE,
  });
  for (const n of resolved.notes) process.stderr.write(`  ${n}\n`);
  for (const w of resolved.warnings) process.stderr.write(`  WARNING: ${w}\n`);
  if (!resolved.codesysPath || !resolved.profileName) {
    process.stderr.write('FATAL: CODESYS path or profile could not be determined.\n');
    process.exit(1);
  }

  let onlinePolicy: OnlinePolicy;
  try {
    onlinePolicy = parsePolicy(opts.onlinePolicy ?? process.env.CODESYS_ONLINE_POLICY);
  } catch (err) {
    process.stderr.write(`FATAL: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
  try {
    for (const t of (opts.trustedTarget as string[]) ?? []) parseTrustedTarget(t);
  } catch (err) {
    process.stderr.write(`FATAL: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
  if (onlinePolicy === 'read-only' && opts.enableEval === true) {
    // eval_python bypasses the gate (dev/SPEC_ONLINE_SAFETY.md 3.4).
    process.stderr.write('FATAL: --enable-eval cannot be combined with the read-only online policy (eval_python bypasses the gate).\n');
    process.exit(1);
  }

  // Build server config
  const config: ServerConfig = {
    codesysPath: resolved.codesysPath,
    profileName: resolved.profileName,
    workspaceDir: opts.workspace.trim(),
    autoLaunch: opts.autoLaunch !== false && !opts.lazyLaunch,
    lazyLaunch: opts.lazyLaunch || false,
    keepAlive: opts.keepAlive || false,
    killExistingCodesys: opts.killExistingCodesys || false,
    timeoutMs: parseInt(opts.timeout, 10) || 60000,
    fallbackHeadless: opts.fallbackHeadless === true,
    enableEval: opts.enableEval === true,
    onlinePolicy,
    trustedTargets: (opts.trustedTarget as string[]) ?? [],
    clientPrompt: opts.clientPrompt !== false,
    verbose: opts.verbose || false,
    debug: opts.debug || false,
    mode: (opts.mode === 'headless' ? 'headless' : 'persistent') as ExecutionMode,
  };

  process.stderr.write(`Starting CODESYS MCP Server v${version}\n`);
  process.stderr.write(`  CODESYS Path: ${config.codesysPath}\n`);
  process.stderr.write(`  Profile: ${config.profileName}\n`);
  process.stderr.write(`  Mode: ${config.mode}\n`);
  process.stderr.write(`  Auto-launch: ${config.autoLaunch}\n`);
  process.stderr.write(`  Online policy: ${config.onlinePolicy}; trusted targets: ${config.trustedTargets.join(', ') || 'none'}\n`);

  startMcpServer(config).catch((err) => {
    process.stderr.write(`FATAL: ${err.message}\n`);
    process.exit(1);
  });
}
