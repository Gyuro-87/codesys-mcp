/**
 * Detect a modal CODESYS dialog from the TS side (read-only, never clicks).
 *
 * While a modal dialog is open, the CODESYS main window is disabled and the
 * dialog is a visible top-level window of the same process, owned by the
 * main window (verified on SP20 P5 with a download error box and a
 * MessageBox: class #32770, text in a Static control, buttons as Button
 * controls). A script waiting on such a dialog never returns, so the IPC
 * poll loop asks this probe and fails fast with the dialog text instead of
 * a bare timeout.
 *
 * The Win32 calls run in a small C# helper compiled once per session into
 * <dir>/DialogProbe-<version>.dll (Add-Type -OutputAssembly) and loaded by
 * later probes, so one probe costs one short PowerShell start.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';

const HELPER_VERSION = 1;
const PROBE_TIMEOUT_MS = 15_000;

export interface DialogWindow {
  title: string;
  className: string;
  owned: boolean;
  texts: string[];
  buttons: string[];
}

export interface DialogProbeResult {
  /** The CODESYS main window exists and is disabled (a modal dialog is up). */
  mainDisabled: boolean;
  dialogs: DialogWindow[];
}

const CSHARP = `
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public static class McpDialogProbe {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, EnumProc f, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  static string T(IntPtr h) { var s = new StringBuilder(4096); GetWindowText(h, s, 4096); return s.ToString(); }
  static string C(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
  static string J(string s) {
    var b = new StringBuilder("\\"");
    foreach (char c in s) {
      if (c == '"' || c == '\\\\') { b.Append('\\\\'); b.Append(c); }
      else if (c < ' ') b.Append(string.Format("\\\\u{0:x4}", (int)c));
      else b.Append(c);
    }
    return b.Append('"').ToString();
  }
  public static string Probe(uint pid) {
    bool mainDisabled = false; var dialogs = new List<string>();
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid || !IsWindowVisible(h)) return true;
      bool owned = GetWindow(h, 4) != IntPtr.Zero;
      string cls = C(h);
      if (!owned && cls.StartsWith("WindowsForms10.Window")) { if (!IsWindowEnabled(h)) mainDisabled = true; return true; }
      if (!owned && cls != "#32770") return true;
      var texts = new List<string>(); var buttons = new List<string>();
      EnumChildWindows(h, (c, l2) => {
        if (!IsWindowVisible(c)) return true;
        string t = T(c); if (t.Length == 0) return true;
        if (C(c) == "Button") buttons.Add(J(t)); else texts.Add(J(t));
        return true;
      }, IntPtr.Zero);
      dialogs.Add("{\\"title\\":" + J(T(h)) + ",\\"className\\":" + J(cls) + ",\\"owned\\":" + (owned ? "true" : "false") +
        ",\\"texts\\":[" + string.Join(",", texts) + "],\\"buttons\\":[" + string.Join(",", buttons) + "]}");
      return true;
    }, IntPtr.Zero);
    return "{\\"mainDisabled\\":" + (mainDisabled ? "true" : "false") + ",\\"dialogs\\":[" + string.Join(",", dialogs) + "]}";
  }
}
`;

function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** PowerShell script: compile the helper once, then probe `pid`. */
export function probeScript(dllPath: string, pid: number): string {
  return [
    '$ErrorActionPreference = "Stop"',
    `$dll = ${psQuote(dllPath)}`,
    'if (-not (Test-Path $dll)) {',
    `  $src = @'\n${CSHARP}\n'@`,
    '  Add-Type -TypeDefinition $src -OutputAssembly $dll -OutputType Library',
    '}',
    'Add-Type -Path $dll',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    `[McpDialogProbe]::Probe(${Math.trunc(pid)})`,
  ].join('\n');
}

/** Parse the helper output; null when it is not the expected JSON. */
export function parseDialogProbe(output: string): DialogProbeResult | null {
  const line = output.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{')).pop();
  if (!line) return null;
  try {
    const data = JSON.parse(line) as DialogProbeResult;
    if (typeof data.mainDisabled !== 'boolean' || !Array.isArray(data.dialogs)) return null;
    return data;
  } catch {
    return null;
  }
}

/** The dialog that blocks CODESYS, if any: needs a disabled main window. */
export function blockingDialog(r: DialogProbeResult | null): DialogWindow | null {
  if (!r || !r.mainDisabled) return null;
  return r.dialogs.find((d) => d.owned) ?? r.dialogs[0] ?? null;
}

export function formatDialog(d: DialogWindow): string {
  const text = d.texts.map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ');
  const buttons = d.buttons.map((b) => b.replace(/&/g, '')).filter(Boolean);
  return `CODESYS dialog is open: ${d.title || '(no title)'} – ${text || '(no text)'}${buttons.length ? ` [${buttons.join(' / ')}]` : ''}`;
}

/**
 * Probe the CODESYS process for a blocking dialog. Returns the formatted
 * message or null (no dialog, or the probe failed - a failing probe must
 * never break a tool call).
 */
export async function findBlockingDialog(pid: number | null, workDir: string): Promise<string | null> {
  if (pid === null || process.platform !== 'win32') return null;
  try {
    fs.mkdirSync(workDir, { recursive: true });
  } catch {
    return null;
  }
  const dll = path.join(workDir, `DialogProbe-${HELPER_VERSION}.dll`);
  const script = probeScript(dll, pid);
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { timeout: PROBE_TIMEOUT_MS, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve(null);
        const d = blockingDialog(parseDialogProbe(String(stdout)));
        resolve(d ? formatDialog(d) : null);
      }
    );
  });
}
