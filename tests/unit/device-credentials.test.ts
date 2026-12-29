import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { credentialHint, deviceCredentialStatus, dialogHint } from '../../src/device-credentials';
import { ScriptManager } from '../../src/script-manager';

describe('deviceCredentialStatus', () => {
  it('reports not configured without a user', () => {
    expect(deviceCredentialStatus({})).toContain('not configured');
    expect(deviceCredentialStatus({ CODESYS_DEVICE_USER: '  ', CODESYS_DEVICE_PASSWORD: 'x' })).toContain('not configured');
  });

  it('shows the user but never the password', () => {
    const s = deviceCredentialStatus({ CODESYS_DEVICE_USER: 'plcuser', CODESYS_DEVICE_PASSWORD: 'S3cret!' });
    expect(s).toContain('user=plcuser');
    expect(s).not.toContain('S3cret!');
  });

  it('flags an empty password', () => {
    expect(deviceCredentialStatus({ CODESYS_DEVICE_USER: 'plcuser' })).toContain('CODESYS_DEVICE_PASSWORD empty');
  });
});

describe('credentialHint', () => {
  const info = "INFO: device credentials: from env CODESYS_DEVICE_USER (user='plcuser')";

  it('explains an auth failure with the credential source', () => {
    const h = credentialHint(`DEBUG: x\n${info}\nError connecting: Login failed: invalid user or password\nSCRIPT_ERROR: ...`);
    expect(h).toContain('authentication failure');
    expect(h).toContain("from env CODESYS_DEVICE_USER (user='plcuser')");
  });

  it('stays silent for non-auth errors (the INFO line itself does not count)', () => {
    expect(credentialHint(`${info}\nNetwork error: No route to host`)).toBe('');
  });

  it('stays silent when a forced online change was refused (download_to_device online_change)', () => {
    expect(credentialHint(`${info}
Error: Online change not possible: Login failed.... Nothing was changed on the PLC.`)).toBe('');
  });

  it('stays silent without the INFO line (non-online tools)', () => {
    expect(credentialHint('Error: wrong password')).toBe('');
  });

  // Texts as seen live in probe V6 (SP20 P5, CODESYS Control Win).
  it('runtime not running: says so, never mentions the password (T10)', () => {
    const h = credentialHint(`${info}\nError connecting to device: Login failed:\nUnable to connect to the device for item 'Device.Application' due to the following reason:\nNo connection to the device. Please rescan your network.Do you want to continue with the items?`);
    expect(h).toMatch(/the PLC does not answer: the runtime is not running/);
    expect(h).not.toMatch(/password|credential|authentication/i);
  });

  it('gateway not running: says so, never mentions the password', () => {
    const h = credentialHint(`Kind warning: the device kind was not checked (Gateway scan failed: Network error: Network call failed. Not connected)\n${info}\nLogin failed:\nUnable to connect to the device for item 'Device.Application' due to the following reason:\nNetwork error: Network call failedDo you want to continue with the items?`);
    expect(h).toMatch(/the gateway does not answer/);
    expect(h).not.toMatch(/password|credential|authentication/i);
  });
});

describe('dialogHint (a modal dialog holds an online call, probe V6)', () => {
  it('Device User Logon: the credentials were not accepted', () => {
    expect(dialogHint('CODESYS dialog is open: Device User Logon – View "Device" Operation: ... [Cancel / OK]'))
      .toMatch(/did not accept the credentials \(CODESYS_DEVICE_USER \/ CODESYS_DEVICE_PASSWORD or set_credentials\)/);
  });

  it('No connection: the runtime does not answer; other dialogs: nothing', () => {
    expect(dialogHint('CODESYS dialog is open: CODESYS – No connection to the device. Please rescan your network. [OK]')).toMatch(/does not answer/);
    expect(dialogHint('CODESYS dialog is open: Save – Overwrite? [Yes / No]')).toBe('');
  });
});

describe('online helper script', () => {
  const sm = new ScriptManager();

  it('applies env credentials inside ensure_online_connection without a password placeholder', () => {
    const src = sm.loadTemplate('ensure_online_connection');
    expect(src).toContain('def apply_device_credentials');
    expect(src).toMatch(/print\("DEBUG: ensure_online_connection"\)\s+apply_device_credentials\(\)/);
    expect(src).toContain("GetEnvironmentVariable('CODESYS_DEVICE_PASSWORD')");
    expect(src).not.toContain('{PASSWORD}');
  });

  it('set_credentials marks the explicit call with the user only', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../src/scripts/set_credentials.py'), 'utf-8');
    expect(src).toContain("SetData('codesys-mcp.explicit-credentials-user', USERNAME)");
    expect(src).not.toMatch(/SetData\([^)]*PASSWORD/);
  });
});
