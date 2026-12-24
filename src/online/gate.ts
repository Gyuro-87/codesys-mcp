/**
 * Confirmation gate for online actions (dev/SPEC_ONLINE_SAFETY.md step 2).
 *
 * Nothing in here knows CODESYS: the target is a plain object, the state a
 * string. A call without `confirm` gets a preview and a one-time code bound to
 * the tool, the parameters, the target and the state; the same call with the
 * code runs the action. The script compares target and state again right
 * before the action (the gate only knows what the preview reported).
 */
import { randomInt } from 'crypto';

export type OnlinePolicy = 'read-only' | 'confirm';
export const ONLINE_POLICIES: OnlinePolicy[] = ['read-only', 'confirm'];

/** Identity of the target as reported by the preview; values are compared as strings. */
export type GateTarget = Record<string, string | boolean | null>;

export interface GateOptions {
  policy: OnlinePolicy;
  /** Node addresses on which an action runs in one call. */
  trustedTargets: string[];
  ttlMs?: number;
  now?: () => number;
  /** Code generator (tests). */
  newCode?: () => string;
}

interface Pending {
  tool: string;
  paramsKey: string;
  target: GateTarget;
  state: string;
  expires: number;
  preview: unknown;
}

export type GateCheck =
  | { ok: true; target: GateTarget; state: string; preview: unknown }
  | { ok: false; reason: string };

// No 0/O, 1/I/L: codes are read and typed by people.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const DEFAULT_TTL_MS = 5 * 60_000;

export function parsePolicy(value: string | undefined): OnlinePolicy {
  const v = (value ?? 'confirm').trim().toLowerCase();
  if (!(ONLINE_POLICIES as string[]).includes(v)) {
    throw new Error(`Unknown online policy '${value}'. Use ${ONLINE_POLICIES.join(' or ')}.`);
  }
  return v as OnlinePolicy;
}

/** JSON with sorted keys, so equal parameters give equal keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).filter((k) => obj[k] !== undefined).sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function sameTarget(a: GateTarget, b: GateTarget): string | null {
  for (const k of Object.keys(a)) {
    if (String(a[k] ?? '') !== String(b[k] ?? '')) return `${k} ${String(a[k] ?? '?')} -> ${String(b[k] ?? '?')}`;
  }
  return null;
}

export class Gate {
  readonly policy: OnlinePolicy;
  readonly trustedTargets: string[];
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly newCode: () => string;
  private readonly pending = new Map<string, Pending>();

  constructor(opts: GateOptions) {
    this.policy = opts.policy;
    this.trustedTargets = opts.trustedTargets.map((t) => t.trim()).filter(Boolean);
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.now = opts.now ?? Date.now;
    this.newCode = opts.newCode ?? (() => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join(''));
  }

  get ttlMinutes(): number {
    return Math.round(this.ttlMs / 60_000);
  }

  isTrusted(node: string | null | undefined): boolean {
    if (!node) return false;
    const n = node.trim().toLowerCase();
    return this.trustedTargets.some((t) => t.toLowerCase() === n);
  }

  /** New code for a preview. */
  issue(tool: string, params: unknown, target: GateTarget, state: string, preview: unknown): string {
    this.prune();
    let code = this.newCode();
    for (let i = 0; this.pending.has(code) && i < 20; i++) code = this.newCode();
    this.pending.set(code, {
      tool, paramsKey: canonicalJson(params), target: { ...target }, state, expires: this.now() + this.ttlMs, preview,
    });
    return code;
  }

  /**
   * Checks and consumes a code. A code is gone after any attempt, also a
   * refused one: the caller gets a new preview anyway.
   */
  consume(code: string, tool: string, params: unknown): GateCheck {
    const key = code.trim().toUpperCase();
    const p = this.pending.get(key);
    this.pending.delete(key);
    if (!p) return { ok: false, reason: `code "${code}" is unknown or was used before` };
    if (this.now() > p.expires) return { ok: false, reason: `code "${code}" expired (valid for ${this.ttlMinutes} minutes)` };
    if (p.tool !== tool) return { ok: false, reason: `code "${code}" belongs to ${p.tool}, not ${tool}` };
    if (p.paramsKey !== canonicalJson(params)) return { ok: false, reason: `the parameters differ from the preview of code "${code}"` };
    return { ok: true, target: p.target, state: p.state, preview: p.preview };
  }

  /** Difference between two targets ("node 0001 -> 0002"), null when equal. */
  static targetChange(before: GateTarget, now: GateTarget): string | null {
    return sameTarget(before, now) ?? sameTarget(now, before);
  }

  private prune(): void {
    const t = this.now();
    for (const [k, p] of this.pending) if (t > p.expires) this.pending.delete(k);
  }
}
