/**
 * list_tasks / configure_task: payload and reply formatting for
 * src/scripts/list_tasks.py and configure_task.py.
 */

export interface TaskInfo {
  name: string;
  kind: string | null;
  interval: string | null;
  priority: string | null;
  event: string | null;
  pous: string[];
}

export interface TaskListResult {
  application: string;
  hasTaskConfiguration: boolean;
  tasks: TaskInfo[];
}

export interface ConfigureTaskPayload {
  applicationPath: string;
  taskName: string;
  create: boolean;
  kind?: string;
  interval?: string;
  priority?: number;
  event?: string;
  addPous: string[];
  removePous: string[];
  position?: number;
  dryRun: boolean;
}

export interface ConfigureTaskResult {
  dryRun: boolean;
  created: boolean;
  before: TaskInfo | null;
  after: TaskInfo;
  warnings: string[];
  /** The task.pous call that removed each program call (diagnostic, see _task_utils.tk_remove_call). */
  removedWith?: string[];
}

const IEC_TIME = /^(t|time|lt|ltime)#[0-9a-z_.]+$/i;

/** Returns an error message, or null if the arguments are consistent. */
export function validateConfigureTask(p: ConfigureTaskPayload): string | null {
  if (p.interval !== undefined && !IEC_TIME.test(p.interval.trim())) {
    return `interval '${p.interval}' is not an IEC time literal (e.g. t#20ms).`;
  }
  if (p.interval !== undefined && p.kind !== undefined && p.kind !== 'Cyclic') {
    return 'interval applies only to Cyclic tasks.';
  }
  if (p.event !== undefined && p.kind !== undefined && !['Event', 'Status', 'ExternalEvent'].includes(p.kind)) {
    return 'event applies only to Event / Status tasks.';
  }
  if (p.position !== undefined && p.addPous.length === 0) {
    return 'position needs addPous.';
  }
  const both = p.addPous.filter((x) => p.removePous.includes(x));
  if (both.length) return `In both addPous and removePous: ${both.join(', ')}.`;
  const nothing = !p.create && p.kind === undefined && p.interval === undefined && p.priority === undefined &&
    p.event === undefined && p.addPous.length === 0 && p.removePous.length === 0;
  if (nothing) return 'Nothing to change; use list_tasks to read the task configuration.';
  return null;
}

export function formatTask(t: TaskInfo): string {
  const attrs = [t.kind, t.interval && (!t.kind || t.kind === 'Cyclic') && `interval ${t.interval}`, t.priority !== null && t.priority !== undefined && `priority ${t.priority}`, t.event && `event ${t.event}`]
    .filter(Boolean)
    .join(', ');
  const calls = t.pous.length ? t.pous.map((p, i) => `${i + 1}. ${p}`).join('  ') : '(no program calls)';
  return `- ${t.name}${attrs ? ` (${attrs})` : ''}\n    ${calls}`;
}

export function formatTaskList(r: TaskListResult): string {
  if (!r.hasTaskConfiguration) return `Application '${r.application}' has no Task Configuration.`;
  if (r.tasks.length === 0) return `Application '${r.application}': Task Configuration has no tasks.`;
  return `Application '${r.application}': ${r.tasks.length} task(s), program calls in call order:\n${r.tasks.map(formatTask).join('\n')}`;
}

export function formatConfigureTaskResult(r: ConfigureTaskResult): string {
  const lines: string[] = [];
  const name = r.after.name;
  lines.push(r.dryRun ? `Dry run for task '${name}': nothing changed.` : `Task '${name}' ${r.created ? 'created' : 'updated'}. Project saved.`);
  if (r.before) lines.push(`Before:\n${formatTask(r.before)}`);
  lines.push(`${r.dryRun ? 'Planned' : 'After'}:\n${formatTask(r.after)}`);
  for (const w of r.warnings) lines.push(`Warning: ${w}`);
  if (r.removedWith?.length) lines.push(`Removed via: ${[...new Set(r.removedWith)].join(', ')}`);
  if (!r.dryRun) lines.push('Compile recommended.');
  return lines.join('\n');
}
