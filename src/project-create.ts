/**
 * create_project with a root device (src/scripts/create_project_device.py):
 * argument mapping and result formatting, kept out of server.ts so they can
 * be unit-tested.
 */

export interface DeviceSpec {
  type: number;
  id: string;
  /** Omitted: the newest installed version of type/id is used. */
  version?: string;
  /** Device node name, default 'Device'. */
  name?: string;
}

export interface DeviceProjectArgs {
  device: DeviceSpec;
  mainTask?: boolean;
  cycleMs?: number;
  plcPrg?: boolean;
  standardLibrary?: boolean;
}

export type DeviceProjectParams = Record<
  | 'DEVICE_NAME' | 'DEVICE_TYPE' | 'DEVICE_ID' | 'DEVICE_VERSION'
  | 'MAIN_TASK' | 'CYCLE_MS' | 'PLC_PRG' | 'STANDARD_LIBRARY',
  string
>;

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Script placeholders for create_project_device, or an error message. */
export function deviceProjectParams(args: DeviceProjectArgs): { params?: DeviceProjectParams; error?: string } {
  const mainTask = args.mainTask !== false;
  const plcPrg = args.plcPrg !== false;
  const deviceName = (args.device.name ?? 'Device').trim();
  const cycleMs = args.cycleMs ?? 20;
  if (!IDENT.test(deviceName)) return { error: `device.name '${deviceName}' is not a valid IEC identifier.` };
  if (!Number.isInteger(cycleMs) || cycleMs < 1) return { error: 'cycleMs must be a positive integer.' };
  if (args.cycleMs !== undefined && !mainTask) return { error: 'cycleMs needs mainTask=true.' };
  return {
    params: {
      DEVICE_NAME: deviceName,
      DEVICE_TYPE: String(args.device.type),
      DEVICE_ID: args.device.id.trim(),
      DEVICE_VERSION: (args.device.version ?? '').trim(),
      MAIN_TASK: mainTask ? 'true' : 'false',
      CYCLE_MS: String(cycleMs),
      PLC_PRG: plcPrg ? 'true' : 'false',
      STANDARD_LIBRARY: args.standardLibrary !== false ? 'true' : 'false',
    },
  };
}

export interface DeviceProjectResult {
  project: string;
  device: { name: string; type: number; id: string; version: string; version_was_default: boolean };
  application: string;
  task: { name: string; interval: string; priority: string } | null;
  plc_prg: boolean;
  libraries_added: string[];
}

export function formatDeviceProjectResult(r: DeviceProjectResult): string {
  const d = r.device;
  const lines = [
    `Project created: ${r.project}`,
    `Device: ${d.name} (type ${d.type}, id '${d.id}', version ${d.version}${d.version_was_default ? ', newest installed' : ''})`,
    `Application: ${d.name}/Plc Logic/${r.application}`,
  ];
  if (r.task) lines.push(`Task: ${r.task.name}, cyclic ${r.task.interval}, priority ${r.task.priority}`);
  if (r.plc_prg) lines.push(`PLC_PRG (ST program)${r.task ? ` assigned to ${r.task.name}` : ', not assigned to a task'}`);
  if (r.libraries_added.length) lines.push(`Libraries added: ${r.libraries_added.join(', ')}`);
  lines.push('Project saved and open.');
  return lines.join('\n');
}
