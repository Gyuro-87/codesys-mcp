/**
 * Name of the tool whose handler is running (0.23.0). The IPC layer uses it to
 * say which call is still running in CODESYS after a timeout, without passing
 * a label through every executeScript call.
 */

import { AsyncLocalStorage } from 'async_hooks';

const store = new AsyncLocalStorage<{ tool: string }>();

export function runInTool<T>(tool: string, fn: () => T): T {
  return store.run({ tool }, fn);
}

/** The running tool, or 'server' for calls made outside a tool handler (shutdown, status checks). */
export function currentTool(): string {
  return store.getStore()?.tool ?? 'server';
}

/**
 * Wrap the registration methods of an MCP server so every handler runs inside
 * runInTool(name). Covers tool(name, ..., handler) and registerTool(name, config, handler).
 */
export function tagToolHandlers(s: { tool: (...a: any[]) => unknown; registerTool: (...a: any[]) => unknown }): void {
  const wrap = (name: string, args: unknown[]) => {
    const i = args.length - 1;
    const handler = args[i];
    if (typeof handler === 'function') {
      args[i] = (...a: unknown[]) => runInTool(name, () => (handler as (...x: unknown[]) => unknown)(...a));
    }
    return args;
  };
  const tool = s.tool.bind(s);
  const registerTool = s.registerTool.bind(s);
  s.tool = (name: string, ...rest: unknown[]) => tool(name, ...wrap(name, rest));
  s.registerTool = (name: string, ...rest: unknown[]) => registerTool(name, ...wrap(name, rest));
}
