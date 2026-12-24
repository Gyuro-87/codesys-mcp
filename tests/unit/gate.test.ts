import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect } from 'vitest';
import { Gate, canonicalJson, parsePolicy } from '../../src/online/gate';
import { AuditLog, auditPathFor, isoWithOffset, unfinishedActions } from '../../src/online/audit';
import { formatPreview, formatTarget, actionLines } from '../../src/gate-preview';

const target = { device: 'Device', node: '0001', application: 'Application', simulation: false };

function gateAt(start = 1_000_000) {
  let t = start;
  let n = 0;
  const gate = new Gate({
    policy: 'confirm', trustedTargets: [' 0001 '], now: () => t, newCode: () => ['K7Q4', 'M2X9', 'P3R5'][n++ % 3],
  });
  return { gate, advance: (ms: number) => { t += ms; } };
}

describe('Gate codes', () => {
  it('a code runs the same call once', () => {
    const { gate } = gateAt();
    const code = gate.issue('write_variable', { a: 1, b: [2] }, target, 'run', { x: 1 });
    expect(code).toBe('K7Q4');
    const c = gate.consume('k7q4', 'write_variable', { b: [2], a: 1 });
    expect(c).toEqual({ ok: true, target, state: 'run', preview: { x: 1 } });
    expect(gate.consume('K7Q4', 'write_variable', { a: 1, b: [2] })).toMatchObject({ ok: false, reason: expect.stringMatching(/unknown or was used before/) });
  });

  it('is bound to the parameters and the tool, and gone after a refused try', () => {
    const { gate } = gateAt();
    const c1 = gate.issue('write_variable', { v: '5' }, target, 'run', null);
    expect(gate.consume(c1, 'write_variable', { v: '6' })).toMatchObject({ ok: false, reason: expect.stringMatching(/parameters differ/) });
    expect(gate.consume(c1, 'write_variable', { v: '5' })).toMatchObject({ ok: false });
    const c2 = gate.issue('write_variable', { v: '5' }, target, 'run', null);
    expect(gate.consume(c2, 'force_variable', { v: '5' })).toMatchObject({ ok: false, reason: expect.stringMatching(/belongs to write_variable/) });
  });

  it('expires after 5 minutes', () => {
    const { gate, advance } = gateAt();
    const code = gate.issue('start_stop_application', { action: 'stop' }, target, 'run', null);
    advance(5 * 60_000 + 1);
    expect(gate.consume(code, 'start_stop_application', { action: 'stop' })).toMatchObject({ ok: false, reason: expect.stringMatching(/expired/) });
    expect(gate.ttlMinutes).toBe(5);
  });

  it('refuses an unknown code', () => {
    const { gate } = gateAt();
    expect(gate.consume('ZZZZ', 'write_variable', {})).toMatchObject({ ok: false, reason: expect.stringMatching(/unknown/) });
  });

  it('default codes are 4 characters without 0/O/1/I/L', () => {
    const gate = new Gate({ policy: 'confirm', trustedTargets: [] });
    for (let i = 0; i < 50; i++) expect(gate.issue('t', { i }, target, 'run', null)).toMatch(/^[2-9A-HJKMNP-Z]{4}$/);
  });

  it('trusted targets match the node address, case-insensitive, never an empty one', () => {
    const { gate } = gateAt();
    expect(gate.isTrusted('0001')).toBe(true);
    expect(gate.isTrusted('0301.3032')).toBe(false);
    expect(gate.isTrusted('')).toBe(false);
    expect(new Gate({ policy: 'confirm', trustedTargets: ['0301.B0F7'] }).isTrusted('0301.b0f7')).toBe(true);
  });

  it('targetChange names the first difference', () => {
    expect(Gate.targetChange(target, { ...target })).toBeNull();
    expect(Gate.targetChange(target, { ...target, simulation: true })).toBe('simulation false -> true');
    expect(Gate.targetChange(target, { ...target, node: '0301.3032' })).toBe('node 0001 -> 0301.3032');
  });
});

describe('policy and canonical parameters', () => {
  it('parsePolicy', () => {
    expect(parsePolicy(undefined)).toBe('confirm');
    expect(parsePolicy(' Read-Only ')).toBe('read-only');
    expect(() => parsePolicy('yolo')).toThrow(/Unknown online policy/);
  });

  it('canonicalJson ignores key order and undefined values', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: undefined } })).toBe(canonicalJson({ a: { d: [1, { x: 1, y: 2 }] }, b: 1 }));
    expect(canonicalJson({ a: 1 })).not.toBe(canonicalJson({ a: '1' }));
  });
});

describe('audit log', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-'));
  const fixed = new Date(2026, 11, 24, 17, 5, 3, 120);
  const action = { tool: 'write_variable', target, parameters: { items: [{ path: 'GVL.a', value: '5' }] }, before: { old: '1' }, trusted: false };

  it('path next to the project', () => {
    expect(auditPathFor(path.join('C:', 'P', 'Plant.project'))).toBe(path.join('C:', 'P', 'Plant.online-audit.jsonl'));
  });

  it('isoWithOffset keeps local time and offset', () => {
    expect(isoWithOffset(fixed)).toMatch(/^2026-12-24T17:05:03\.120[+-]\d\d:\d\d$/);
  });

  it('writes start and done lines that join by id', () => {
    const file = path.join(dir, 'a.online-audit.jsonl');
    const log = new AuditLog(file, '0.21.0', () => fixed);
    const id = log.start(action);
    expect(unfinishedActions(file).map((e) => e.id)).toEqual([id]);
    expect(log.finish(id, action, 'done', { readBack: '5' })).toBeNull();
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ phase: 'start', id, tool: 'write_variable', target, parameters: action.parameters, before: { old: '1' }, trusted: false, serverVersion: '0.21.0' });
    expect(lines[1]).toMatchObject({ phase: 'done', id, after: { readBack: '5' } });
    expect(lines[1].error).toBeUndefined();
    expect(unfinishedActions(file)).toEqual([]);
  });

  it('a start without an end stays unfinished; failed and refused close it', () => {
    const file = path.join(dir, 'b.online-audit.jsonl');
    const log = new AuditLog(file, '0.21.0');
    const a = log.start(action);
    const b = log.start(action);
    const c = log.start(action);
    log.finish(b, action, 'failed', undefined, 'boom');
    log.finish(c, action, 'refused', undefined, 'target changed');
    expect(unfinishedActions(file).map((e) => e.id)).toEqual([a]);
    expect(unfinishedActions(path.join(dir, 'missing.jsonl'))).toEqual([]);
  });

  it('start throws when the file cannot be written; finish reports it', () => {
    const bad = path.join(dir, 'no-such-dir', 'x.online-audit.jsonl');
    const log = new AuditLog(bad, '0.21.0');
    expect(() => log.start(action)).toThrow();
    expect(log.finish('id', action, 'done')).toMatch(/ENOENT|no such file/i);
  });
});

describe('preview text', () => {
  const info = { target: { device: 'Device', node: '0001', gateway: 'Gateway-1', application: 'Application', simulation: false }, state: 'run', loggedIn: true, forced: ['GVL.xPump'] };

  it('write preview with target, values, forces and the code', () => {
    const text = formatPreview('write_variable', info, { items: [{ path: 'GVL.rSetpoint', old: 'REAL#20', requested: '45.0' }] }, '7K4Q', 5);
    expect(text.split('\n')).toEqual([
      'PREVIEW - nothing was changed.',
      'Target:  Device "Device", node 0001, gateway Gateway-1, application "Application", state run, simulation: no',
      'Action:  write_variable',
      '         GVL.rSetpoint   REAL#20 -> 45.0',
      'Forced variables on the target: 1 (GVL.xPump)',
      'To run it, repeat the call with the same parameters and confirm: "7K4Q".  Valid for 5 minutes, one use.',
    ]);
  });

  it('unknown simulation is treated as a real PLC; forces unknown without login', () => {
    const t = formatTarget({ ...info, target: { ...info.target, simulation: 'unknown' } });
    expect(t).toContain('simulation: unknown (treated as a real PLC)');
    const text = formatPreview('download_to_device', { ...info, loggedIn: false, state: 'unknown', forced: null },
      { mode: 'auto', stops: 'only if an online change is not possible (then full download)', bootApplication: true, restoreState: true, forcesRemoved: null }, 'AAAA', 5);
    expect(text).toContain('boot application: created');
    expect(text).toContain('forces removed by the download: unknown (not logged in)');
    expect(text).toContain('Forced variables on the target: unknown (not logged in)');
  });

  it('release marks variables not forced by this session; start/stop shows the states', () => {
    const lines = actionLines('release_force', { items: [{ path: 'PLC_PRG.a', old: 'INT#5' }, { path: 'iD', old: null }], restore: true }, new Set(['plc_prg.a']));
    expect(lines).toContain('         PLC_PRG.a   now INT#5');
    expect(lines).toContain('         iD   now ?   (not forced by this session)');
    expect(lines.join('\n')).toContain('restore: the value from before the force');
    expect(actionLines('start_stop_application', { action: 'stop', stateNow: 'run', stateAfter: 'stop' })).toContain('         stop: state run -> stop');
    expect(actionLines('download_to_device', { mode: 'full', stops: 'yes', bootApplication: false, forcesRemoved: ['GVL.a'] }).join('\n'))
      .toMatch(/boot application: not created[\s\S]*forces removed by the download: GVL.a/);
  });
});
