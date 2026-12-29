import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect } from 'vitest';
import { Gate, canonicalJson, formatTrustedTarget, isLocalDefaultGateway, isLoopbackAddress, parsePolicy, parseTrustedTarget, splitHostPort } from '../../src/online/gate';
import { AuditLog, auditPathFor, isoWithOffset, sameAuditTarget, supersedes, unfinishedActions } from '../../src/online/audit';
import { formatPreview, formatTarget, actionLines, summaryLine } from '../../src/gate-preview';

const target = { device: 'Device', node: '0001', gateway: 'Gateway-1', gatewayAddress: 'localhost:1217', application: 'Application', simulation: false };

function gateAt(start = 1_000_000) {
  let t = start;
  let n = 0;
  const gate = new Gate<{ run: string }>({
    policy: 'confirm', trustedTargets: [' Gateway-1/0001 '], now: () => t, newCode: () => ['K7Q4', 'M2X9', 'P3R5'][n++ % 3],
  });
  const issue = (summary: string, tool = 'write_variable') =>
    gate.issue({ tool, summary, target, state: 'run', preview: { x: 1 }, payload: { run: summary } });
  return { gate, issue, advance: (ms: number) => { t += ms; } };
}

describe('Gate codes (confirm_online_action)', () => {
  it('a code with its exact summary runs the stored action once', () => {
    const { gate, issue } = gateAt();
    const code = issue('Gateway-1/0001 "Device": write PLC_PRG.a INT#1 -> 2');
    expect(code).toBe('K7Q4');
    const c = gate.consume('k7q4', 'Gateway-1/0001 "Device": write PLC_PRG.a INT#1 -> 2');
    expect(c.ok).toBe(true);
    if (c.ok) expect(c.pending).toMatchObject({ tool: 'write_variable', target, state: 'run', preview: { x: 1 }, payload: { run: 'Gateway-1/0001 "Device": write PLC_PRG.a INT#1 -> 2' } });
    expect(gate.consume('K7Q4', 'Gateway-1/0001 "Device": write PLC_PRG.a INT#1 -> 2')).toMatchObject({ ok: false, reason: expect.stringMatching(/unknown or was used before/) });
  });

  it('a summary that differs by one character is refused and the code is gone; the pending action comes back for a new preview', () => {
    const { gate, issue } = gateAt();
    const code = issue('G/0001 "D": write a 1 -> 2');
    const c = gate.consume(code, 'G/0001 "D": write a 1 -> 3');
    expect(c).toMatchObject({ ok: false, reason: expect.stringMatching(/summary differs/), pending: { payload: { run: 'G/0001 "D": write a 1 -> 2' } } });
    expect(gate.consume(code, 'G/0001 "D": write a 1 -> 2')).toMatchObject({ ok: false, reason: expect.stringMatching(/unknown/) });
    expect(gate.consume(issue('x'), ' x')).toMatchObject({ ok: false });
  });

  it('expires after 5 minutes', () => {
    const { gate, issue, advance } = gateAt();
    const code = issue('s', 'start_stop_application');
    advance(5 * 60_000 + 1);
    expect(gate.consume(code, 's')).toMatchObject({ ok: false, reason: expect.stringMatching(/expired/), pending: { tool: 'start_stop_application' } });
    expect(gate.ttlMinutes).toBe(5);
  });

  it('a late code is still reported as expired after other codes were issued', () => {
    const { gate, issue, advance } = gateAt();
    const code = issue('s');
    advance(5 * 60_000 + 1);
    issue('t');
    expect(gate.consume(code, 's')).toMatchObject({ ok: false, reason: expect.stringMatching(/expired/) });
  });

  it('refuses an unknown code without a pending action', () => {
    const { gate } = gateAt();
    const c = gate.consume('ZZZZ', 's');
    expect(c).toMatchObject({ ok: false, reason: expect.stringMatching(/unknown/) });
    expect('pending' in c && c.pending).toBeFalsy();
  });

  it('default codes are 4 characters without 0/O/1/I/L', () => {
    const gate = new Gate({ policy: 'confirm', trustedTargets: [] });
    for (let i = 0; i < 50; i++) {
      expect(gate.issue({ tool: 't', summary: String(i), target, state: 'run', preview: null, payload: null })).toMatch(/^[2-9A-HJKMNP-Z]{4}$/);
    }
  });

  it('targetChange names the first difference', () => {
    expect(Gate.targetChange(target, { ...target })).toBeNull();
    expect(Gate.targetChange(target, { ...target, simulation: true })).toBe('simulation false -> true');
    expect(Gate.targetChange(target, { ...target, node: '0301.1032' })).toBe('node 0001 -> 0301.1032');
  });
});

describe('trusted targets <gateway>/<node>', () => {
  it('parses name / node and name@address / node; a node alone is a start-up error', () => {
    expect(parseTrustedTarget('Gateway-1/0001')).toEqual({ gateway: 'Gateway-1', address: null, node: '0001' });
    expect(parseTrustedTarget(' GW@192.0.2.10:1217/0301.1032 ')).toEqual({ gateway: 'GW', address: '192.0.2.10:1217', node: '0301.1032' });
    expect(() => parseTrustedTarget('0001')).toThrow(/use <gateway>\/<node>[\s\S]*different PLC behind every gateway/);
    expect(() => parseTrustedTarget('Gateway-1/')).toThrow();
    expect(() => parseTrustedTarget('@x/0001')).toThrow(/empty gateway/);
    expect(() => new Gate({ policy: 'confirm', trustedTargets: ['0001'] })).toThrow();
    expect(formatTrustedTarget(parseTrustedTarget('GW@h:1/0002'))).toBe('GW@h:1/0002');
  });

  it('a name-only entry trusts the gateway only on this computer and the default port 1217', () => {
    const { gate } = gateAt();
    expect(gate.isTrusted(target)).toBe(true);
    expect(gate.isTrusted({ ...target, gateway: 'gateway-1', node: '0001', gatewayAddress: '127.0.0.1:1217' })).toBe(true);
    expect(gate.isTrusted({ ...target, gatewayAddress: '[::1]:1217' })).toBe(true);
    expect(gate.isTrusted({ ...target, gatewayAddress: '127.0.0.1:11217' })).toBe(false); // e.g. an SSH tunnel
    expect(gate.isTrusted({ ...target, gatewayAddress: 'localhost' })).toBe(false); // port unknown
    expect(gate.isTrusted({ ...target, gatewayAddress: 'localhost:x' })).toBe(false);
    expect(gate.isTrusted({ ...target, gatewayAddress: '192.0.2.10:1217' })).toBe(false);
    expect(gate.isTrusted({ ...target, gatewayAddress: '' })).toBe(false);
    expect(gate.isTrusted({ ...target, node: '0301.1032' })).toBe(false);
    expect(gate.isTrusted({ ...target, gateway: 'Gateway-2' })).toBe(false);
    expect(gate.isTrusted({ ...target, node: '' })).toBe(false);
  });

  it('a tunnel port is trusted only with the full form', () => {
    const gate = new Gate({ policy: 'confirm', trustedTargets: ['Gateway-1@127.0.0.1:11217/0001'] });
    expect(gate.isTrusted({ ...target, gatewayAddress: '127.0.0.1:11217' })).toBe(true);
    expect(gate.isTrusted({ ...target, gatewayAddress: 'localhost:1217' })).toBe(false);
  });

  it('splitHostPort / isLocalDefaultGateway', () => {
    expect(splitHostPort('LocalHost:1217')).toEqual({ host: 'localhost', port: 1217 });
    expect(splitHostPort('[::1]:99')).toEqual({ host: '::1', port: 99 });
    expect(splitHostPort('::1')).toEqual({ host: '::1', port: null });
    expect(isLocalDefaultGateway('127.0.0.1:1217')).toBe(true);
    expect(isLocalDefaultGateway('127.0.0.1:1218')).toBe(false);
    expect(isLocalDefaultGateway(null)).toBe(false);
  });

  it('an entry with an address needs exactly that gateway address', () => {
    const gate = new Gate({ policy: 'confirm', trustedTargets: ['GW@192.0.2.10:1217/0301.10F7'] });
    expect(gate.isTrusted({ ...target, gateway: 'GW', gatewayAddress: '192.0.2.10:1217', node: '0301.10f7' })).toBe(true);
    expect(gate.isTrusted({ ...target, gateway: 'GW', gatewayAddress: '192.0.2.11:1217', node: '0301.10F7' })).toBe(false);
  });

  it('isLoopbackAddress', () => {
    for (const a of ['localhost', 'localhost:1217', '127.0.0.1:1217', '127.1.2.3', '::1', '[::1]:1217']) expect(isLoopbackAddress(a)).toBe(true);
    for (const a of ['', null, '192.0.2.1:1217', 'localhost.example.com', '128.0.0.1']) expect(isLoopbackAddress(a)).toBe(false);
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

  it('a later success of the same tool on the same target supersedes an unfinished start; other lines stay', () => {
    const file = path.join(dir, 'c.online-audit.jsonl');
    const log = new AuditLog(file, '0.22.0');
    const killed = log.start({ ...action, tool: 'download_to_device', target: { ...target, gatewayAddress: undefined } });
    const otherTool = log.start(action);
    const otherTarget = log.start({ ...action, tool: 'download_to_device', target: { ...target, node: '0002' } });
    const before = fs.readFileSync(file, 'utf8');
    const ok = log.start({ ...action, tool: 'download_to_device' });
    log.finish(ok, { ...action, tool: 'download_to_device' }, 'done');
    expect(log.supersede(ok, { ...action, tool: 'download_to_device' })).toEqual([killed]);
    const text = fs.readFileSync(file, 'utf8');
    expect(text.startsWith(before)).toBe(true);
    const last = JSON.parse(text.trim().split('\n').pop()!);
    expect(last).toMatchObject({ phase: 'superseded', id: killed, supersededBy: ok, tool: 'download_to_device' });
    expect(unfinishedActions(file).map((e) => e.id)).toEqual([otherTool, otherTarget]);
    expect(log.supersede(ok, { ...action, tool: 'download_to_device' })).toEqual([]);
  });

  it('write / force / release supersede only when every old variable is touched; release all covers every release', () => {
    const w = (...p: string[]) => ({ action: 'write', items: p.map((path) => ({ path, value: '1' })) });
    expect(supersedes('write_variable', w('PLC_PRG.a', 'PLC_PRG.b'), w('plc_prg.B', 'PLC_PRG.a', 'PLC_PRG.c'))).toBe(true);
    expect(supersedes('write_variable', w('PLC_PRG.a', 'PLC_PRG.b'), w('PLC_PRG.a'))).toBe(false);
    expect(supersedes('force_variable', w('a'), w('a'))).toBe(true);
    const r = (paths: string[], all = false) => ({ action: 'release', paths, all, restore: false });
    expect(supersedes('release_force', r(['a', 'b']), r(['a']))).toBe(false);
    expect(supersedes('release_force', r(['a']), r(['A', 'b']))).toBe(true);
    expect(supersedes('release_force', r(['a', 'b']), r([], true))).toBe(true);
    expect(supersedes('release_force', r([], true), r([], true))).toBe(true);
    expect(supersedes('release_force', r([], true), r(['a', 'b']))).toBe(false);
    expect(supersedes('download_to_device', { mode: 'full' }, { mode: 'auto' })).toBe(true);
    expect(supersedes('start_stop_application', { action: 'start' }, { action: 'stop' })).toBe(true);
  });

  it('supersede() skips a write whose variables the new write does not cover', () => {
    const file = path.join(dir, 'd.online-audit.jsonl');
    const log = new AuditLog(file, '0.22.0');
    const w = (...p: string[]) => ({ ...action, parameters: { action: 'write', items: p.map((x) => ({ path: x, value: '1' })) } });
    const ab = log.start(w('GVL.a', 'GVL.b'));
    const a = log.start(w('GVL.a'));
    const ok = log.start(w('GVL.a'));
    log.finish(ok, w('GVL.a'), 'done');
    expect(log.supersede(ok, w('GVL.a'))).toEqual([a]);
    expect(unfinishedActions(file).map((e) => e.id)).toEqual([ab]);
  });

  it('sameAuditTarget compares gatewayAddress only when both lines have it', () => {
    const base = { project: 'P', device: 'D', deviceType: 'T', gateway: 'Gateway-1', node: '0001', application: 'A', applicationGuid: 'G' };
    expect(sameAuditTarget({ ...base, gatewayAddress: 'localhost:1217' }, { ...base, gatewayAddress: 'LOCALHOST:1217' })).toBe(true);
    expect(sameAuditTarget({ ...base, gatewayAddress: 'localhost:1217' }, { ...base, gatewayAddress: '127.0.0.1:11217' })).toBe(false);
    expect(sameAuditTarget(base, { ...base, gatewayAddress: '127.0.0.1:11217' })).toBe(true); // old line without the field
    expect(sameAuditTarget({ ...base, gatewayAddress: 'localhost:1217' }, base)).toBe(true);
    expect(sameAuditTarget(base, { ...base, node: '0002' })).toBe(false);
  });

  it('supersede() does not close a start behind another gateway address', () => {
    const file = path.join(dir, 'e.online-audit.jsonl');
    const log = new AuditLog(file, '0.22.0');
    const dl = (addr: string) => ({ ...action, tool: 'download_to_device', target: { ...target, gatewayAddress: addr } });
    const tunnel = log.start(dl('127.0.0.1:11217'));
    const ok = log.start(dl('localhost:1217'));
    log.finish(ok, dl('localhost:1217'), 'done');
    expect(log.supersede(ok, dl('localhost:1217'))).toEqual([]);
    expect(unfinishedActions(file).map((e) => e.id)).toEqual([tunnel]);
  });

  it('start throws when the file cannot be written; finish reports it', () => {
    const bad = path.join(dir, 'no-such-dir', 'x.online-audit.jsonl');
    const log = new AuditLog(bad, '0.21.0');
    expect(() => log.start(action)).toThrow();
    expect(log.finish('id', action, 'done')).toMatch(/ENOENT|no such file/i);
  });
});

describe('preview text', () => {
  const info = { target: { device: 'Device', node: '0001', gateway: 'Gateway-1', gatewayAddress: 'localhost:1217', application: 'Application', simulation: false }, state: 'run', loggedIn: true, forced: ['GVL.xPump'] };

  it('write preview with target, values, forces and the code', () => {
    const p = { items: [{ path: 'GVL.rSetpoint', old: 'REAL#20', requested: '45.0' }, { path: 'GVL.xOn', old: 'FALSE', requested: 'TRUE' }] };
    const summary = summaryLine('write_variable', info, p);
    expect(summary).toBe('Gateway-1/0001 "Device": write GVL.rSetpoint REAL#20 -> 45.0, GVL.xOn FALSE -> TRUE');
    const text = formatPreview('write_variable', info, p, '7K4Q', summary, 5);
    expect(text.split('\n')).toEqual([
      'PREVIEW - nothing was changed.',
      'Target:  Device "Device", node 0001, gateway Gateway-1 (localhost:1217), application "Application", state run, simulation: no',
      'Action:  write_variable',
      '         GVL.rSetpoint   REAL#20 -> 45.0',
      '         GVL.xOn   FALSE -> TRUE',
      'Forced variables on the target: 1 (GVL.xPump)',
      'To run it, call confirm_online_action with code "7K4Q" and exactly this summary (valid for 5 minutes, one use):',
      'Summary: Gateway-1/0001 "Device": write GVL.rSetpoint REAL#20 -> 45.0, GVL.xOn FALSE -> TRUE',
    ]);
  });

  it('unknown simulation is treated as a real PLC; forces unknown without login', () => {
    const t = formatTarget({ ...info, target: { ...info.target, simulation: 'unknown' } });
    expect(t).toContain('simulation: unknown (treated as a real PLC)');
    const text = formatPreview('download_to_device', { ...info, loggedIn: false, state: 'unknown', forced: null },
      { mode: 'auto', stops: 'only if an online change is not possible (then full download)', bootApplication: true, restoreState: true, forcesRemoved: null }, 'AAAA', 'S', 5);
    expect(text).toContain('boot application: created');
    expect(text).toContain('forces removed by the download: unknown (not logged in)');
    expect(text).toContain('Forced variables on the target: unknown (not logged in)');
  });

  it('summaries of the other tools', () => {
    expect(summaryLine('force_variable', info, { items: [{ path: 'a', old: 'INT#0', requested: '7' }] })).toBe('Gateway-1/0001 "Device": force a INT#0 -> 7');
    expect(summaryLine('release_force', info, { items: [{ path: 'a', old: 'INT#7' }], restore: true })).toBe('Gateway-1/0001 "Device": release a INT#7 -> restored');
    expect(summaryLine('start_stop_application', info, { action: 'stop', stateNow: 'run', stateAfter: 'stop' })).toBe('Gateway-1/0001 "Device": stop application "Application" run -> stop');
    expect(summaryLine('download_to_device', { ...info, state: 'unknown', forced: null }, { mode: 'auto', restoreState: true, bootApplication: true, forcesRemoved: null }))
      .toBe('Gateway-1/0001 "Device": download application "Application" mode auto, stops: only if an online change is not possible, ' +
        'restarted afterwards: if it was running, boot application yes, forces removed: unknown');
    expect(summaryLine('download_to_device', info, { mode: 'full', restoreState: true, bootApplication: false, forcesRemoved: ['GVL.xPump'] }))
      .toBe('Gateway-1/0001 "Device": download application "Application" mode full, stops: yes, restarted afterwards: yes, boot application no, forces removed: GVL.xPump');
    expect(summaryLine('download_to_device', { ...info, state: 'stop' }, { mode: 'online_change', restoreState: true, bootApplication: true, forcesRemoved: [] }))
      .toMatch(/mode online_change, stops: no, restarted afterwards: no \(state stop\), boot application yes, forces removed: none$/);
    expect(summaryLine('download_to_device', info, { mode: 'full', restoreState: false, bootApplication: true, forcesRemoved: [] }))
      .toMatch(/stops: yes, restarted afterwards: no \(restoreState=false\),/);
  });

  it('create_boot_application (0.24.0, T5/T6): the summary says the code source and that it starts after a restart', () => {
    expect(summaryLine('create_boot_application', info, { codeSource: 'the PLC code, which is the project code', codeSame: true }))
      .toBe('Gateway-1/0001 "Device": create boot application of "Application" from the PLC code, which is the project code: this is what starts after a PLC restart');
    expect(summaryLine('create_boot_application', info, { codeSource: 'the PLC code, which DIFFERS from the project (fromPlcCode)', codeSame: false }))
      .toContain('DIFFERS from the project (fromPlcCode)');
    expect(actionLines('create_boot_application', { codeSource: 'the PLC code, which is the project code' }).join('\n'))
      .toContain('the running application is not stopped');
  });

  it('control characters of a value read from the PLC become spaces in the summary', () => {
    const s = summaryLine('write_variable', info, { items: [{ path: 'GVL.sText', old: "'a\r\nb\tc'", requested: "'x'" }] });
    expect(s).toBe(`Gateway-1/0001 "Device": write GVL.sText 'a  b c' -> 'x'`);
    expect(s).not.toMatch(/[\u0000-\u001f]/);
    expect(summaryLine('release_force', info, { items: [{ path: 'a', old: '1\u0000' }] })).toBe('Gateway-1/0001 "Device": release a 1  -> kept');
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
