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
}

function sim(v: GateTarget[string]): string {
  if (v === true || v === 'True' || v === 'true') return 'yes';
  if (v === false || v === 'False' || v === 'false') return 'no';
  return 'unknown (treated as a real PLC)';
}

export function formatTarget(info: GateInfo): string {
  const t = info.target;
  return `Target:  Device "${t.device ?? '?'}", node ${t.node || '?'}, gateway ${t.gateway || '?'}, ` +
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
  }
  return lines;
}

export function formatPreview(tool: string, info: GateInfo, p: PreviewData, code: string, ttlMinutes: number,
  sessionForced?: Set<string>): string {
  return [
    'PREVIEW - nothing was changed.',
    formatTarget(info),
    ...actionLines(tool, p, sessionForced),
    forcedLine(info),
    `To run it, repeat the call with the same parameters and confirm: "${code}".  Valid for ${ttlMinutes} minutes, one use.`,
  ].join('\n');
}
