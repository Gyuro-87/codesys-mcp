import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { parseDialogProbe, blockingDialog, formatDialog, probeScript } from '../../src/dialog-probe';
import { IpcClient, DEFAULT_IPC_CONFIG, DIALOG_PENDING_NOTE, CODESYS_GONE_PREFIX } from '../../src/ipc';

const downloadError = JSON.stringify({
  mainDisabled: true,
  dialogs: [{
    title: 'CODESYS', className: '#32770', owned: true,
    texts: ["Error while downloading item 'Device.Application':\nObject reference not set to an instance of an object.\n\nDo you want to continue with the remaining items?"],
    buttons: ['&Yes', '&No'],
  }],
});

describe('dialog probe parsing', () => {
  it('formats a blocking dialog with title, flattened text and buttons', () => {
    const d = blockingDialog(parseDialogProbe(`noise\n${downloadError}\n`));
    expect(d).not.toBeNull();
    expect(formatDialog(d!)).toBe(
      "CODESYS dialog is open: CODESYS – Error while downloading item 'Device.Application': Object reference not set to an instance of an object. Do you want to continue with the remaining items? [Yes / No]"
    );
  });

  it('ignores windows while the main window is enabled (no modal dialog)', () => {
    const r = parseDialogProbe(JSON.stringify({ mainDisabled: false, dialogs: [{ title: 'x', className: '#32770', owned: true, texts: [], buttons: [] }] }));
    expect(blockingDialog(r)).toBeNull();
  });

  it('returns null for unexpected output', () => {
    expect(parseDialogProbe('')).toBeNull();
    expect(parseDialogProbe('{"foo":1}')).toBeNull();
    expect(parseDialogProbe('{not json')).toBeNull();
  });

  it('compiles the helper once and only reads windows', () => {
    const ps = probeScript("C:\\Temp\\it's\\DialogProbe-1.dll", 1234);
    expect(ps).toContain("$dll = 'C:\\Temp\\it''s\\DialogProbe-1.dll'");
    expect(ps).toContain('if (-not (Test-Path $dll))');
    expect(ps).toContain('[McpDialogProbe]::Probe(1234)');
    expect(ps).not.toMatch(/SendMessage|PostMessage|BM_CLICK/);
  });
});

describe('IpcClient dialog detection', () => {
  it('fails fast with the dialog message while no result arrives', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesys-mcp-dlg-'));
    const client = new IpcClient({ ...DEFAULT_IPC_CONFIG, baseDir: dir });
    await client.ensureDirectories();
    let probes = 0;
    client.setDialogProbe(async () => (++probes >= 2 ? 'CODESYS dialog is open: T – X [OK]' : null), 200, 200);
    const t0 = Date.now();
    await expect(client.sendCommand('print 1', 30_000)).rejects.toThrow('CODESYS dialog is open: T – X [OK]' + DIALOG_PENDING_NOTE);
    // the command waits on the dialog: it counts as running, the next call is refused (0.23.0)
    expect(client.getRunning()).not.toBeNull();
    await expect(client.sendCommand('print 2', 1_000)).rejects.toThrow(/Refused: CODESYS is still running/);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(probes).toBe(2);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('fails at once when CODESYS is gone (death probe), without waiting for the timeout', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesys-mcp-dlg-'));
    const client = new IpcClient({ ...DEFAULT_IPC_CONFIG, baseDir: dir });
    await client.ensureDirectories();
    let dead = false;
    client.setDeathProbe(() => (dead ? 'CODESYS process died unexpectedly' : null));
    setTimeout(() => { dead = true; }, 300);
    const t0 = Date.now();
    await expect(client.sendCommand('print 1', 60_000)).rejects.toThrow(`${CODESYS_GONE_PREFIX}CODESYS process died unexpectedly`);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(fs.readdirSync(path.join(dir, 'commands')).filter((f) => f.endsWith('.command.json'))).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the plain timeout when there is no dialog', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesys-mcp-dlg-'));
    const client = new IpcClient({ ...DEFAULT_IPC_CONFIG, baseDir: dir });
    await client.ensureDirectories();
    client.setDialogProbe(async () => null, 100, 100);
    await expect(client.sendCommand('print 1', 800)).rejects.toThrow(/timed out after 800ms/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
