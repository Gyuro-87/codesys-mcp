#!/usr/bin/env node
/**
 * CLI entry point for codesys-mcp-hc.
 */

import { program } from 'commander';
import { startMcpServer } from './server';
import { ServerConfig, ExecutionMode } from './types';
import { detectInstallations, formatDetectReport, resolveCodesys } from './codesys-detect';

let version = '0.1.0';
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const pkg = require('../package.json');
  version = pkg.version;
} catch {
  // ignore
}

program
  .name('codesys-mcp-hc')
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
  .option('--keep-alive', 'Keep CODESYS running after server stops', false)
  .option('--kill-existing-codesys', 'Kill any running CODESYS.exe before launching (dev convenience; off by default)', false)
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
    verbose: opts.verbose || false,
    debug: opts.debug || false,
    mode: (opts.mode === 'headless' ? 'headless' : 'persistent') as ExecutionMode,
  };

  process.stderr.write(`Starting CODESYS MCP Server v${version}\n`);
  process.stderr.write(`  CODESYS Path: ${config.codesysPath}\n`);
  process.stderr.write(`  Profile: ${config.profileName}\n`);
  process.stderr.write(`  Mode: ${config.mode}\n`);
  process.stderr.write(`  Auto-launch: ${config.autoLaunch}\n`);

  startMcpServer(config).catch((err) => {
    process.stderr.write(`FATAL: ${err.message}\n`);
    process.exit(1);
  });
}
