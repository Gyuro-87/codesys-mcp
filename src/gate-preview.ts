/**
 * Preview text of the gated CODESYS online tools (dev/SPEC_ONLINE_SAFETY.md 3.2).
 * Input: the RESULT_JSON of a script run in preview mode ({gate, preview}).
 */
import { GateTarget } from './online/gate';

export interface GateInfo {
  target: GateTarget;
  state: string;
  loggedIn: boolean;
  /** null: not logged in, forces unknown (an empty list then means nothing, G5). */
  forced: string[] | null;
}

export interface PreviewItem {
  path: string;
  old: string | null;
  requested?: string;
}

export interface PreviewData {
  // online_values
  action?: string;
  items?: PreviewItem[];
  restore?: boolean;
  // start_stop_application
  stateNow?: string;
  stateAfter?: string;
  // download_to_device
  mode?: string;
  stops?: string;
  bootApplication?: boolean;
  restoreState?: boolean;
  forcesRemoved?: string[] | null;
  // create_boot_application
  codeSource?: string;
  codeSame?: boolean | null;
  // reset_application (stateNow, forcesRemoved above)
  resetMode?: string;
  exceptionActive?: boolean | null;
}

/** Effect of a reset on the variables (dev/SPEC_DIAGNOSTICS.md 5.2, probe P6). */
export function resetEffect(mode: string | undefined): string {
  return mode === 'cold'
    ? 'normal variables re-initialised, RETAIN LOST, PERSISTENT kept'
    : 'normal variables re-initialised, RETAIN and PERSISTENT kept';
}

function forcesText(fr: string[] | null | undefined): string {
  return fr === null || fr === undefined ? 'unknown' : fr.length ? fr.join(', ') : 'none';
}

function sim(v: GateTarget[string]): string {
  if (v === true || v === 'True' || v === 'true') return 'yes';
  if (v === false || v === 'False' || v === 'false') return 'no';
  return 'unknown (treated as a real PLC)';
}

export function formatTarget(info: GateInfo): string {
  const t = info.target;
  const gw = `${t.gateway || '?'}${t.gatewayAddress ? ` (${t.gatewayAddress})` : ''}`;
  return `Target:  Device "${t.device ?? '?'}", node ${t.node || '?'}, gateway ${gw}, ` +
    `application "${t.application ?? '?'}", state ${info.state}, simulation: ${sim(t.simulation)}`;
}

function forcedLine(info: GateInfo): string {
  if (info.forced === null) return 'Forced variables on the target: unknown (not logged in)';
  return `Forced variables on the target: ${info.forced.length}${info.forced.length ? ` (${info.forced.join(', ')})` : ''}`;
}

/** Action lines of a preview. `sessionForced`: lower-case paths forced by this server session. */
export function actionLines(tool: string, p: PreviewData, sessionForced: Set<string> = new Set()): string[] {
  const lines = [`Action:  ${tool}`];
  const pad = '         ';
  switch (tool) {
    case 'write_variable':
    case 'force_variable':
      for (const i of p.items ?? []) lines.push(`${pad}${i.path}   ${i.old ?? '?'} -> ${i.requested ?? '?'}`);
      if (tool === 'force_variable') lines.push(`${pad}(held until release_force; a download removes it)`);
      break;
    case 'release_force':
      if (!(p.items ?? []).length) lines.push(`${pad}nothing is forced`);
      for (const i of p.items ?? []) {
        const mark = sessionForced.has(i.path.toLowerCase()) ? '' : '   (not forced by this session)';
        lines.push(`${pad}${i.path}   now ${i.old ?? '?'}${mark}`);
      }
      lines.push(`${pad}${p.restore ? 'restore: the value from before the force is written back' : 'no restore: the program takes the variable over at once'}`);
      break;
    case 'start_stop_application':
      lines.push(`${pad}${p.action ?? '?'}: state ${p.stateNow ?? '?'} -> ${p.stateAfter ?? '?'}`);
      break;
    case 'download_to_device': {
      lines.push(`${pad}mode ${p.mode ?? '?'}; application stops: ${p.stops ?? '?'}`);
      lines.push(`${pad}boot application: ${p.bootApplication ? 'created (the change survives a power cycle)' : 'not created'}`);
      if (p.restoreState) lines.push(`${pad}a running application is started again afterwards`);
      const fr = p.forcesRemoved;
      lines.push(`${pad}forces removed by the download: ${fr === null || fr === undefined ? 'unknown (not logged in)' : fr.length ? fr.join(', ') : 'none'}`);
      break;
    }
    case 'reset_application':
      lines.push(`${pad}${p.resetMode ?? '?'} reset: ${resetEffect(p.resetMode)}`);
      lines.push(`${pad}the application is stopped (state ${p.stateNow ?? '?'} -> stop) and is not started again: use start_stop_application`);
      if (p.exceptionActive) lines.push(`${pad}the exception of the application is cleared`);
      lines.push(`${pad}forces removed by the reset (all of them): ${forcesText(p.forcesRemoved)}`);
      break;
    case 'create_boot_application':
      lines.push(`${pad}saves ${p.codeSource ?? 'the PLC code'} as the boot application`);
      lines.push(`${pad}this is the code the PLC starts after a restart or power cycle; the running application is not stopped`);
      break;
  }
  return lines;
}

/**
 * One line the user approves in the confirm_online_action prompt: gateway,
 * node, device, action and every value old -> new. Written by the server; the
 * confirmation must repeat it exactly.
 */
/** Control characters (a value read from the PLC may hold any) become spaces: the summary is one line. */
function oneLine(v: string | null | undefined): string {
  return (v ?? '?').replace(/[\u0000-\u001f\u007f]/g, ' ');
}

/** Does the application stop, by download mode (preview `stops` mirrors download_to_device.py _STOPS). */
function stopsText(mode: string | undefined): string {
  switch (mode) {
    case 'full': return 'yes';
    case 'auto': return 'only if an online change is not possible';
    case 'online_change': return 'no';
    default: return 'unknown';
  }
}

/** Is the application started again after the download (restoreState and the state of the preview). */
function restartText(p: PreviewData, state: string): string {
  if (!p.restoreState) return 'no (restoreState=false)';
  if (state === 'run') return 'yes';
  if (state === 'unknown') return 'if it was running';
  return `no (state ${state})`;
}

export function summaryLine(tool: string, info: GateInfo, p: PreviewData): string {
  const t = info.target;
  const where = `${t.gateway || '?'}/${t.node || '?'} "${t.device ?? '?'}"`;
  const items = (p.items ?? []).map((i) => ({ ...i, old: oneLine(i.old) }));
  let what: string;
  switch (tool) {
    case 'write_variable':
      what = `write ${items.map((i) => `${i.path} ${i.old ?? '?'} -> ${i.requested ?? '?'}`).join(', ')}`;
      break;
    case 'force_variable':
      what = `force ${items.map((i) => `${i.path} ${i.old ?? '?'} -> ${i.requested ?? '?'}`).join(', ')}`;
      break;
    case 'release_force':
      what = `release ${items.map((i) => `${i.path} ${i.old ?? '?'} -> ${p.restore ? 'restored' : 'kept'}`).join(', ')}`;
      break;
    case 'start_stop_application':
      what = `${p.action ?? '?'} application "${t.application ?? '?'}" ${p.stateNow ?? '?'} -> ${p.stateAfter ?? '?'}`;
      break;
    case 'download_to_device': {
      const fr = p.forcesRemoved;
      what = `download application "${t.application ?? '?'}" mode ${p.mode ?? '?'}, stops: ${stopsText(p.mode)}, ` +
        `restarted afterwards: ${restartText(p, info.state)}, boot application ${p.bootApplication ? 'yes' : 'no'}, ` +
        `forces removed: ${fr === null || fr === undefined ? 'unknown' : fr.length ? fr.join(', ') : 'none'}`;
      break;
    }
    case 'reset_application':
      what = `${p.resetMode ?? '?'} reset of application "${t.application ?? '?'}" ${p.stateNow ?? '?'} -> stop, ` +
        `${resetEffect(p.resetMode)}, forces removed: ${forcesText(p.forcesRemoved)}`;
      break;
    case 'create_boot_application':
      what = `create boot application of "${t.application ?? '?'}" from ${p.codeSource ?? 'the PLC code'}: ` +
        'this is what starts after a PLC restart';
      break;
    default:
      what = tool;
  }
  return `${where}: ${what}`;
}

export function formatPreview(tool: string, info: GateInfo, p: PreviewData, code: string, summary: string, ttlMinutes: number,
  sessionForced?: Set<string>): string {
  return [
    'PREVIEW - nothing was changed.',
    formatTarget(info),
    ...actionLines(tool, p, sessionForced),
    forcedLine(info),
    `To run it, call confirm_online_action with code "${code}" and exactly this summary (valid for ${ttlMinutes} minutes, one use):`,
    `Summary: ${summary}`,
  ].join('\n');
}
