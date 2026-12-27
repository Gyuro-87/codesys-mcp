import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { waitForStoppingServer, STOPPING_SIGNAL } from '../../src/launcher';

// Adoption while the previous server stops (/mcp starts the next server 0.6 s
// after closing the old one's stdin): never adopt a CODESYS that is about to
// quit, never start a second one next to a CODESYS that stays open.
describe('waitForStoppingServer', () => {
  const dirs: string[] = [];
  const mk = (marker?: object) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cmcp-stop-'));
    dirs.push(d);
    if (marker) fs.writeFileSync(path.join(d, STOPPING_SIGNAL), JSON.stringify(marker));
    return d;
  };
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
  const fast = { maxWaitMs: 3000, graceMs: 200, pollMs: 20 };
  // a PID that is certainly not running
  const DEAD = 0x7ffffff0;

  it('adopts at once without a marker', async () => {
    expect(await waitForStoppingServer(mk(), () => true, fast)).toBe('adopt');
  });

  it('skips the session when the stopping server closes CODESYS', async () => {
    const d = mk({ serverPid: DEAD });
    let alive = true;
    setTimeout(() => { alive = false; }, 100);
    expect(await waitForStoppingServer(d, () => alive, { ...fast, graceMs: 1000 })).toBe('closed');
  });

  it('adopts when the stopping server keeps CODESYS open (marker removed)', async () => {
    const other = { serverPid: process.ppid || DEAD };
    const d = mk(other);
    setTimeout(() => fs.unlinkSync(path.join(d, STOPPING_SIGNAL)), 100);
    const t = Date.now();
    expect(await waitForStoppingServer(d, () => true, { ...fast, graceMs: 2000 })).toBe('adopt');
    expect(Date.now() - t).toBeLessThan(1500);
  });

  it('adopts after a grace period when the stopping server was killed, and removes its marker', async () => {
    const d = mk({ serverPid: DEAD });
    const t = Date.now();
    expect(await waitForStoppingServer(d, () => true, fast)).toBe('adopt');
    expect(Date.now() - t).toBeGreaterThanOrEqual(190);
    expect(fs.existsSync(path.join(d, STOPPING_SIGNAL))).toBe(false);
  });

  it('gives up waiting after the limit even if the stopping server hangs', async () => {
    const d = mk({ serverPid: process.ppid || DEAD });
    expect(await waitForStoppingServer(d, () => true, { maxWaitMs: 300, graceMs: 5000, pollMs: 20 })).toBe('adopt');
  });
});
