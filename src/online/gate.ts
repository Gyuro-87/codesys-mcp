/**
 * Confirmation gate for online actions (dev/SPEC_ONLINE_SAFETY.md step 2).
 *
 * Nothing in here knows CODESYS: the target is a plain object, the state a
 * string. A gated tool called on an untrusted target gets a preview, a
 * one-time code and a one-line summary; confirm_online_action(code, summary)
 * runs the action with the parameters stored at the preview. The script
 * compares target and state again right before the action.
 */
import { randomInt } from 'crypto';

export type OnlinePolicy = 'read-only' | 'confirm';
export const ONLINE_POLICIES: OnlinePolicy[] = ['read-only', 'confirm'];

/** Identity of the target as reported by the preview; values are compared as strings. */
export type GateTarget = Record<string, string | boolean | null>;

export interface GateOptions {
  policy: OnlinePolicy;
  /** `<gateway>[@host:port]/<node>` entries on which an action runs at once. */
  trustedTargets: string[];
  ttlMs?: number;
  now?: () => number;
  /** Code generator (tests). */
  newCode?: () => string;
}

/** A pending action: what the preview saw and what runs on confirmation. */
export interface Pending<P = unknown> {
  tool: string;
  summary: string;
  target: GateTarget;
  state: string;
  preview: unknown;
  /** Whatever the caller needs to run the action later (parameters, project). */
  payload: P;
  expires: number;
}

export type GateCheck<P = unknown> =
  | { ok: true; pending: Pending<P> }
  /** `pending` is set when the code was known: the caller can show a new preview. */
  | { ok: false; reason: string; pending?: Pending<P> };

export interface TrustedTarget {
  gateway: string;
  /** `host:port` of the gateway; null: the gateway must be this computer's (loopback, port 1217). */
  address: string | null;
  node: string;
}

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

/**
 * `<gateway>/<node>` or `<gateway>@<host>:<port>/<node>`. A node address alone
 * is refused: node 0001 is the local runtime of whichever gateway is used, so
 * without the gateway it names a different PLC behind every gateway.
 */
export function parseTrustedTarget(value: string): TrustedTarget {
  const v = value.trim();
  const slash = v.lastIndexOf('/');
  if (slash <= 0 || slash === v.length - 1) {
    throw new Error(
      `--trusted-target '${value}': use <gateway>/<node>, e.g. Gateway-1/0001 (the gateway of this computer, ` +
      `localhost:1217) or Gateway-1@192.0.2.10:1217/0301.1032 (any other gateway address or port, e.g. a tunnel). A node address alone names a different PLC behind ` +
      `every gateway (0001 is the local runtime of the gateway in use).`);
  }
  const gw = v.slice(0, slash).trim();
  const node = v.slice(slash + 1).trim();
  const at = gw.indexOf('@');
  if (at === 0 || at === gw.length - 1) throw new Error(`--trusted-target '${value}': empty gateway name or address.`);
  return at > 0
    ? { gateway: gw.slice(0, at).trim(), address: gw.slice(at + 1).trim(), node }
    : { gateway: gw, address: null, node };
}

export function formatTrustedTarget(t: TrustedTarget): string {
  return `${t.gateway}${t.address ? `@${t.address}` : ''}/${t.node}`;
}

/** Default TCP port of the CODESYS gateway. */
export const DEFAULT_GATEWAY_PORT = 1217;

/** Host and port of 'host:port', '[v6]:port' or a bare host (port null). */
export function splitHostPort(address: string): { host: string; port: number | null } {
  const a = address.trim().toLowerCase();
  let host = a;
  let port: string | null = null;
  if (a.startsWith('[')) {
    const end = a.indexOf(']');
    host = a.slice(1, end);
    if (a[end + 1] === ':') port = a.slice(end + 2);
  } else if ((a.match(/:/g) ?? []).length === 1) {
    [host, port] = a.split(':');
  }
  const n = port !== null && /^\d+$/.test(port) ? Number(port) : null;
  return { host, port: n };
}

/** localhost, 127.x.x.x or ::1, with or without :port. */
export function isLoopbackAddress(address: string | null | undefined): boolean {
  if (!address) return false;
  const { host } = splitHostPort(address);
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/**
 * The gateway of this computer: loopback host and the default port 1217. Any
 * other port may be a tunnel to another machine (SSH), so it is not trusted
 * by name; a port that cannot be read neither.
 */
export function isLocalDefaultGateway(address: string | null | undefined): boolean {
  return !!address && isLoopbackAddress(address) && splitHostPort(address).port === DEFAULT_GATEWAY_PORT;
}

function sameTarget(a: GateTarget, b: GateTarget): string | null {
  for (const k of Object.keys(a)) {
    if (String(a[k] ?? '') !== String(b[k] ?? '')) return `${k} ${String(a[k] ?? '?')} -> ${String(b[k] ?? '?')}`;
  }
  return null;
}

export class Gate<P = unknown> {
  readonly policy: OnlinePolicy;
  readonly trustedTargets: TrustedTarget[];
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly newCode: () => string;
  private readonly pending = new Map<string, Pending<P>>();

  /** Throws on a malformed trusted target (start-up error). */
  constructor(opts: GateOptions) {
    this.policy = opts.policy;
    this.trustedTargets = opts.trustedTargets.map((t) => t.trim()).filter(Boolean).map(parseTrustedTarget);
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.now = opts.now ?? Date.now;
    this.newCode = opts.newCode ?? (() => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join(''));
  }

  get ttlMinutes(): number {
    return Math.round(this.ttlMs / 60_000);
  }

  /**
   * Gateway name and node must match (case-insensitive). An entry without an
   * address trusts the gateway only while it points at this computer on the
   * default port 1217; one with an address needs that exact gateway address.
   */
  isTrusted(target: GateTarget): boolean {
    const gw = String(target.gateway ?? '').trim().toLowerCase();
    const node = String(target.node ?? '').trim().toLowerCase();
    const addr = String(target.gatewayAddress ?? '').trim().toLowerCase();
    if (!gw || !node) return false;
    return this.trustedTargets.some((t) =>
      t.gateway.toLowerCase() === gw && t.node.toLowerCase() === node &&
      (t.address ? t.address.toLowerCase() === addr : isLocalDefaultGateway(addr)));
  }

  /** New code for a preview. */
  issue(p: Omit<Pending<P>, 'expires'>): string {
    this.prune();
    let code = this.newCode();
    for (let i = 0; this.pending.has(code) && i < 20; i++) code = this.newCode();
    this.pending.set(code, { ...p, target: { ...p.target }, expires: this.now() + this.ttlMs });
    return code;
  }

  /**
   * Checks and consumes a code. The summary must equal the one of the
   * preview, character for character. A code is gone after any attempt, also
   * a refused one: the caller shows a new preview.
   */
  consume(code: string, summary: string): GateCheck<P> {
    const key = code.trim().toUpperCase();
    const p = this.pending.get(key);
    this.pending.delete(key);
    if (!p) return { ok: false, reason: `code "${code}" is unknown or was used before` };
    if (this.now() > p.expires) return { ok: false, reason: `code "${code}" expired (valid for ${this.ttlMinutes} minutes)`, pending: p };
    if (p.summary !== summary) {
      return { ok: false, reason: `the summary differs from the preview of code "${code}" (it must be copied exactly)`, pending: p };
    }
    return { ok: true, pending: p };
  }

  /** Difference between two targets ("node 0001 -> 0002"), null when equal. */
  static targetChange(before: GateTarget, now: GateTarget): string | null {
    return sameTarget(before, now) ?? sameTarget(now, before);
  }

  /** Drops codes one more TTL after they expired: until then a late try is told "expired", not "unknown". */
  private prune(): void {
    const t = this.now();
    for (const [k, p] of this.pending) if (t > p.expires + this.ttlMs) this.pending.delete(k);
  }
}
