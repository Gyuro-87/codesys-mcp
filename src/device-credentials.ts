/**
 * PLC login credentials from the environment (CODESYS_DEVICE_USER /
 * CODESYS_DEVICE_PASSWORD).
 *
 * The values are not passed through scripts: CODESYS inherits the MCP
 * server's environment and the `ensure_online_connection` helper
 * (`apply_device_credentials`) reads them there right before every online
 * operation. This module only reports the configuration and explains auth
 * failures; it never returns or logs the password.
 */

export const ENV_DEVICE_USER = 'CODESYS_DEVICE_USER';
export const ENV_DEVICE_PASSWORD = 'CODESYS_DEVICE_PASSWORD';

const INFO_PREFIX = 'INFO: device credentials:';
/** Printed by download_to_device.py when a forced online change is refused. */
const ONLINE_CHANGE_REJECTED = 'Online change not possible';

/** One status line for get_codesys_status. */
export function deviceCredentialStatus(env: NodeJS.ProcessEnv = process.env): string {
  const user = (env[ENV_DEVICE_USER] ?? '').trim();
  if (!user) return `Device credentials: not configured (${ENV_DEVICE_USER} not set)`;
  const pw = env[ENV_DEVICE_PASSWORD];
  return (
    `Device credentials: from env (user=${user}` +
    (pw ? ')' : `, ${ENV_DEVICE_PASSWORD} empty)`) +
    ' - applied before every online operation; an adopted CODESYS session keeps the env it was launched with'
  );
}

const AUTH_PATTERN =
  /credential|password|passwort|authenticat|access denied|not authori[sz]ed|user ?management|login failed|invalid user|wrong user/i;

/**
 * Hint appended to a failed online tool result when the error looks like an
 * authentication problem. Uses the INFO line printed by
 * apply_device_credentials to say where the credentials came from.
 * Returns '' when the output does not look like an auth failure.
 */
export function credentialHint(output: string): string {
  const lines = output.split(/\r?\n/);
  const info = lines.find((l) => l.startsWith(INFO_PREFIX));
  const rest = lines.filter((l) => !l.startsWith(INFO_PREFIX)).join('\n');
  if (!info || !AUTH_PATTERN.test(rest)) return '';
  // download_to_device mode='online_change' (OnlineChangeOption.Force): CODESYS
  // reports an impossible online change as a bare "Login failed...".
  if (rest.includes(ONLINE_CHANGE_REJECTED)) return '';
  const source = info.slice(INFO_PREFIX.length).trim();
  return (
    `\nHint: the login looks like an authentication failure. Credentials used: ${source}. ` +
    `Check ${ENV_DEVICE_USER} / ${ENV_DEVICE_PASSWORD} (restart CODESYS with shutdown_codesys after changing them; ` +
    `an adopted session keeps its old environment) or call set_credentials.`
  );
}
