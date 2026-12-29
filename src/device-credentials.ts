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

/** Gateway service not running / not reachable (probe V6, SP20 P5). */
const NO_GATEWAY = /Network call failed|Gateway scan failed/i;
/** Runtime not running, or the node is not the PLC (probe V6, SP20 P5). */
const NO_RUNTIME = /No connection to the device|rescan your network/i;

export const HINT_NO_GATEWAY =
  'Hint: the gateway does not answer: the CODESYS Gateway service is not running, or the gateway address is wrong.';
export const HINT_NO_RUNTIME =
  'Hint: the PLC does not answer: the runtime is not running, or the saved node is not the PLC ' +
  '(connect_to_device with ipAddress lists the nodes of the gateway scan).';

/**
 * Hint appended to a failed online tool result. A connection error (gateway
 * or runtime not answering, probe V6) gets its own hint first: CODESYS words
 * it as "Login failed", which used to be taken for a wrong password. Otherwise,
 * when the error looks like an authentication problem, the INFO line printed
 * by apply_device_credentials says where the credentials came from.
 * Returns '' for other errors and for non-online tools (no INFO line).
 */
export function credentialHint(output: string): string {
  const lines = output.split(/\r?\n/);
  const info = lines.find((l) => l.startsWith(INFO_PREFIX));
  const rest = lines.filter((l) => !l.startsWith(INFO_PREFIX)).join('\n');
  if (!info) return '';
  if (NO_GATEWAY.test(rest)) return `\n${HINT_NO_GATEWAY}`;
  if (NO_RUNTIME.test(rest)) return `\n${HINT_NO_RUNTIME}`;
  if (!AUTH_PATTERN.test(rest)) return '';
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

/**
 * Explanation for a modal dialog that holds an online call (probe V6): the
 * Device User Logon dialog means the credentials were not accepted; "No
 * connection to the device" means the runtime does not answer. '' otherwise.
 */
export function dialogHint(dialog: string): string {
  if (/Device User Logon/i.test(dialog)) {
    return ` The PLC did not accept the credentials (${ENV_DEVICE_USER} / ${ENV_DEVICE_PASSWORD} or set_credentials) and asks for a user in the IDE; Cancel there ends the call without a login.`;
  }
  if (NO_RUNTIME.test(dialog)) return ' The PLC does not answer (runtime not running?); OK there ends the call.';
  return '';
}
