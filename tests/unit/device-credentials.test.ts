import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { credentialHint, deviceCredentialStatus } from '../../src/device-credentials';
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
    expect(src).toContain("SetData('codesys-mcp-hc.explicit-credentials-user', USERNAME)");
    expect(src).not.toMatch(/SetData\([^)]*PASSWORD/);
  });
});
