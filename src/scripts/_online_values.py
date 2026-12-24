# Online values: write, force, release and list helpers (0.20.0).
#
# Needs _text_utils and ensure_online_connection (with_executor).
#
# Probe facts, SP20 P5 (dev/SPEC_ONLINE_SAFETY.md 2.3):
# - Prepared values live in the IDE session (they survive between script
#   calls and include values prepared in the IDE). write_prepared_values and
#   force_prepared_values commit ALL of them, so a call refuses to run while
#   prepared values it did not set exist. set_prepared_value(expr, '') clears
#   one prepared value.
# - write_prepared_values writes once without forcing.
# - A single release is set_unforce_value(expr, restore) followed by
#   force_prepared_values; write_prepared_values raises "Error in the
#   application." on such an entry and leaves it prepared.
# - get_forced_expressions returns the declared spelling without the
#   application name: compare paths case-insensitively.
# - The first reads right after a login may fail with "Not logged in".
# - An online change or a full download removes all forces.

import time

OV_MAX_ITEMS = 50
OV_SPECIAL_VALUES = (u'<unforce>', u'<unforce and restore>')


def ov_decode_payload(b64):
    """Decode a base64(utf-8 JSON) payload sent by the TS layer."""
    import json, System
    if not b64:
        return {}
    raw = System.Convert.FromBase64String(b64)
    return json.loads(System.Text.Encoding.UTF8.GetString(raw))


def ov_key(expr):
    return _to_unicode(expr).strip().lower()


def ov_match(entry, path):
    """Does an entry of the forced / prepared list stand for this path?

    The lists name a variable as it was first referred to in the IDE session:
    a local forced in a POU editor comes back without its scope ('iD' for
    PLC_PRG.iD, W5), and later references to it get that name too. Such an
    unqualified entry matches every path ending in '.<name>': a write is
    rather refused than silently overwritten by a force.
    """
    ke = ov_key(entry)
    kp = ov_key(path)
    return ke == kp or (u'.' not in ke and kp.endswith(u'.' + ke))


def ov_find(entries, path):
    return [e for e in entries if ov_match(e, path)]


def ov_err(e):
    """Exception text without a trailing period (the messages add their own)."""
    try:
        t = _to_unicode(e.message) or _to_unicode(str(e))
    except Exception:
        t = _to_unicode(repr(e))
    return t.rstrip().rstrip(u'.')


def ov_items(payload):
    """(path, value) pairs of a write / force payload, checked again here."""
    items = []
    seen = set()
    for it in payload.get(u'items') or []:
        path = _to_unicode(it.get(u'path')).strip()
        value = _to_unicode(it.get(u'value')).strip()
        if not path:
            raise ValueError(u"Empty variable path.")
        if not value:
            raise ValueError(u"Empty value for '%s' (an empty prepared value would clear it)." % path)
        if value.lower() in OV_SPECIAL_VALUES:
            raise ValueError(u"'%s' is not a value; use release_force." % value)
        if ov_key(path) in seen:
            raise ValueError(u"'%s' is given twice." % path)
        seen.add(ov_key(path))
        items.append((path, value))
    if not items:
        raise ValueError(u"No variables given.")
    if len(items) > OV_MAX_ITEMS:
        raise ValueError(u"At most %d variables per call." % OV_MAX_ITEMS)
    return items


def ov_list(oa, name):
    res = with_executor(getattr(oa, name))
    return [_to_unicode(x) for x in (res or [])]


def ov_logged_in(oa):
    try:
        return bool(with_executor(lambda: oa.is_logged_in))
    except Exception:
        return False


def ov_require_login(oa):
    if not ov_logged_in(oa):
        raise RuntimeError(u"Not logged in to the PLC. Call connect_to_device first.")


def ov_read(oa, expr, tries=3):
    """(True, value literal) or (False, error text)."""
    last = u''
    for i in range(tries):
        try:
            r = with_executor(oa.read_value, expr)
            if r is None:
                return False, u"no value"
            v = r.value if hasattr(r, 'value') else r
            return True, _to_unicode(v)
        except Exception as e:
            last = ov_err(e)
            if u'not logged in' in last.lower() and i < tries - 1:
                time.sleep(0.5)
                continue
            break
    return False, last


def ov_strip_type(v):
    """'DINT#5' -> '5', 'T#5s' -> '5s'; strings and plain values unchanged."""
    s = _to_unicode(v).strip()
    if s[:1] in (u"'", u'"') or u'#' not in s:
        return s
    head, tail = s.split(u'#', 1)
    if head and head[0].isalpha() and all(c.isalnum() or c == u'_' for c in head):
        return tail
    return s


def ov_same(requested, read):
    a = ov_strip_type(requested)
    b = ov_strip_type(read)
    if a.lower() == b.lower():
        return True
    try:
        fa = float(a)
        fb = float(b)
    except ValueError:
        return False
    return abs(fa - fb) <= 1e-5 * max(1.0, abs(fa))


def ov_prepared_text(oa):
    out = []
    for p in ov_list(oa, 'get_prepared_expressions'):
        try:
            pv = _to_unicode(with_executor(oa.get_prepared_value, p))
        except Exception:
            pv = u'?'
        out.append((p, pv))
    return out


def ov_refuse_foreign_prepared(oa):
    prepared = ov_prepared_text(oa)
    if prepared:
        raise RuntimeError(
            u"Refused: the application has prepared values this call did not set: %s. "
            u"Committing would write them too. They belong to the user: write or clear them in the "
            u"IDE first. Nothing was changed." % u', '.join(u'%s = %s' % pv for pv in prepared))


def ov_clear(oa, exprs):
    """Clear prepared values; returns the ones that could not be cleared."""
    left = []
    for x in exprs:
        try:
            with_executor(oa.set_prepared_value, x, u'')
        except Exception as e:
            left.append(u'%s (%s)' % (x, ov_err(e)))
    return left


def _ov_except(left):
    return (u', except ' + u', '.join(left)) if left else u''


def ov_prepare(oa, pairs, release_restore=None):
    """Prepare every pair; on a failure clear what this call prepared.

    pairs: (expr, value); with release_restore not None, set_unforce_value
    (expr, release_restore) is prepared instead of the value.
    """
    done = []
    for expr, value in pairs:
        try:
            if release_restore is None:
                with_executor(oa.set_prepared_value, expr, value)
            else:
                with_executor(oa.set_unforce_value, expr, release_restore)
        except Exception as e:
            left = ov_clear(oa, done + [expr])
            raise RuntimeError(
                u"Preparing '%s' failed: %s. The values prepared by this call were cleared%s; "
                u"nothing was changed on the PLC." % (expr, ov_err(e), _ov_except(left)))
        done.append(expr)
    return done


def ov_commit(oa, fn_name, own):
    try:
        with_executor(getattr(oa, fn_name))
    except Exception as e:
        left = ov_clear(oa, own)
        now = []
        for x in own:
            ok, v = ov_read(oa, x, 1)
            now.append(u'%s = %s' % (x, v if ok else u'(unreadable)'))
        raise RuntimeError(
            u"%s failed: %s. The prepared values were cleared%s. CODESYS may have committed "
            u"some of them; values now: %s." % (fn_name, ov_err(e), _ov_except(left), u', '.join(now)))
    # A committed value leaves the prepared list; clear what is left of ours.
    rest = [x for x in own if ov_find(ov_list(oa, 'get_prepared_expressions'), x)]
    return ov_clear(oa, rest) if rest else []


def ov_set(oa, items, action, preview=False):
    """Write (action 'write') or force (action 'force') the (path, value) items.

    preview: run every check and read the old values, change nothing.
    """
    forced_before = ov_list(oa, 'get_forced_expressions')
    if action == 'write':
        hit = [u"%s (listed as '%s')" % (p, ov_find(forced_before, p)[0])
               if ov_key(ov_find(forced_before, p)[0]) != ov_key(p) else p
               for p, v in items if ov_find(forced_before, p)]
        if hit:
            raise RuntimeError(
                u"Refused: forced, a write would be overwritten by the force at once: %s. "
                u"Release it with release_force first, or change the forced value with "
                u"force_variable. Nothing was changed." % u', '.join(hit))
    ov_refuse_foreign_prepared(oa)
    rows = []
    for p, v in items:
        ok, old = ov_read(oa, p)
        if not ok:
            raise RuntimeError(
                u"Cannot read '%s': %s. Check the path ('PLC_PRG.x', 'GVL.x', no 'Application.' "
                u"prefix). Nothing was changed." % (p, old))
        rows.append({u'path': p, u'old': old, u'requested': v})
    if preview:
        return {u'action': action, u'items': rows, u'forcedBefore': forced_before}
    own = ov_prepare(oa, items)
    left = ov_commit(oa, 'write_prepared_values' if action == 'write' else 'force_prepared_values', own)
    time.sleep(0.3)
    notes = []
    errors = []
    if left:
        errors.append(u"Could not clear prepared values: %s" % u', '.join(left))
    for r in rows:
        ok, now = ov_read(oa, r[u'path'])
        # A committed value can arrive a moment later (W5: a force still read
        # the old value after 0.3 s): wait up to 2 s for the requested value,
        # for a write also for any change (the program may write it at once).
        waited = 0
        while (ok and not ov_same(r[u'requested'], now)
               and not (action == 'write' and now != r[u'old']) and waited < 8):
            time.sleep(0.25)
            waited += 1
            ok, now = ov_read(oa, r[u'path'])
        r[u'readBack'] = now if ok else None
        r[u'matches'] = bool(ok and ov_same(r[u'requested'], now))
        if not r[u'matches']:
            what = (u"reads back %s" % now) if ok else (u"read back failed: %s" % now)
            if action == 'write':
                notes.append(u"%s %s (the program may have written it since)" % (r[u'path'], what))
            else:
                errors.append(u"%s %s, not the forced value %s" % (r[u'path'], what, r[u'requested']))
    forced_after = ov_list(oa, 'get_forced_expressions')
    before_keys = set(ov_key(x) for x in forced_before)
    after_keys = set(ov_key(x) for x in forced_after)
    new_entries = [x for x in forced_after if ov_key(x) not in before_keys]
    if action == 'force':
        missing = [p for p, v in items if not ov_find(forced_after, p)]
        if missing:
            errors.append(u"Not in the forced list after the force: %s" % u', '.join(missing))
    else:
        now_forced = [p for p, v in items if ov_find(new_entries, p)]
        if now_forced:
            errors.append(u"Forced after the write: %s" % u', '.join(now_forced))
    appeared = [x for x in new_entries if not [p for p, v in items if ov_match(x, p)]]
    gone = [g for g in forced_before if ov_key(g) not in after_keys]
    warnings = []
    if appeared:
        warnings.append(u"Forced meanwhile outside this call: %s" % u', '.join(appeared))
    if gone:
        warnings.append(u"No longer forced, not by this call: %s" % u', '.join(gone))
    return {u'action': action, u'items': rows, u'forcedBefore': forced_before,
            u'forcedAfter': forced_after, u'notes': notes, u'warnings': warnings, u'errors': errors}


def ov_release(oa, paths, release_all, restore, preview=False):
    forced_before = ov_list(oa, 'get_forced_expressions')
    if release_all:
        targets = list(forced_before)
        bare = [t for t in targets if u'.' not in t]
        if restore and bare:
            raise RuntimeError(
                u"Refused: CODESYS lists %s without scope (forced in a POU editor), so the value before the "
                u"force cannot be restored by that name. Release them with variablePaths and the full "
                u"path (e.g. 'PLC_PRG.%s'), or with all: true without restore. Nothing was changed." % (
                    u', '.join(bare), bare[0]))
    else:
        missing = [p for p in paths if not ov_find(forced_before, p)]
        if missing:
            raise RuntimeError(
                u"Refused: not forced: %s. Forced now: %s. Nothing was changed." % (
                    u', '.join(missing), u', '.join(forced_before) or u'nothing'))
        # The full path of the caller also releases an entry listed without
        # scope (W5: set_unforce_value('PLC_PRG.iD') released the IDE force 'iD').
        targets = [ov_find(forced_before, p)[0] if ov_key(ov_find(forced_before, p)[0]) == ov_key(p) else p
                   for p in paths]
    result = {u'action': u'release', u'restore': bool(restore), u'items': [],
              u'forcedBefore': forced_before, u'forcedAfter': forced_before,
              u'notes': [], u'warnings': [], u'errors': []}
    if not targets:
        result[u'notes'].append(u"Nothing is forced.")
        return result
    ov_refuse_foreign_prepared(oa)
    rows = []
    for t in targets:
        ok, old = ov_read(oa, t)
        rows.append({u'path': t, u'old': old if ok else None})
    if preview:
        result[u'items'] = rows
        return result
    left = []
    if release_all and not restore:
        with_executor(oa.unforce_all_values)
    else:
        own = ov_prepare(oa, [(t, None) for t in targets], bool(restore))
        left = ov_commit(oa, 'force_prepared_values', own)
    time.sleep(0.3)
    if left:
        result[u'errors'].append(u"Could not clear prepared values: %s" % u', '.join(left))
    for r in rows:
        ok, now = ov_read(oa, r[u'path'])
        # The restored value arrives later than a plain release (W7: still the
        # forced value after 0.3 s, restored a moment later): wait up to 2 s.
        waited = 0
        while restore and ok and r[u'old'] is not None and now == r[u'old'] and waited < 8:
            time.sleep(0.25)
            waited += 1
            ok, now = ov_read(oa, r[u'path'])
        r[u'readBack'] = now if ok else None
        if restore and ok and now == r[u'old']:
            result[u'notes'].append(u"%s still reads the forced value %s after 2 s; read it again (the value "
                                    u"before the force may have been the same)" % (r[u'path'], now))
    forced_after = ov_list(oa, 'get_forced_expressions')
    before_keys = set(ov_key(x) for x in forced_before)
    after_keys = set(ov_key(x) for x in forced_after)
    still = [t for t in targets if ov_find(forced_after, t)]
    if still:
        result[u'errors'].append(u"Still forced after the release: %s" % u', '.join(still))
    appeared = [x for x in forced_after if ov_key(x) not in before_keys]
    gone = [x for x in forced_before if ov_key(x) not in after_keys and not [t for t in targets if ov_match(x, t)]]
    if appeared:
        result[u'warnings'].append(u"Forced meanwhile outside this call: %s" % u', '.join(appeared))
    if gone:
        result[u'warnings'].append(u"No longer forced, not by this call: %s" % u', '.join(gone))
    result[u'items'] = rows
    result[u'forcedAfter'] = forced_after
    return result


def ov_list_state(oa):
    forced = []
    for f in ov_list(oa, 'get_forced_expressions'):
        ok, v = ov_read(oa, f)
        if not ok and u'.' not in f:
            v = u"listed without scope (forced in a POU editor); read or release it with the full path, " \
                u"e.g. 'PLC_PRG.%s'" % f
        forced.append({u'path': f, u'value': v if ok else None, u'error': None if ok else v})
    prepared = [{u'path': p, u'value': v} for p, v in ov_prepared_text(oa)]
    return {u'action': u'list', u'forced': forced, u'prepared': prepared}


def ov_forced_if_logged_in(oa):
    """Forced expressions, or None when not logged in (never logs in)."""
    if not ov_logged_in(oa):
        return None
    try:
        return ov_list(oa, 'get_forced_expressions')
    except Exception as e:
        print("DEBUG: get_forced_expressions failed: %s" % ov_err(e))
        return None


def ov_print_forced(label, forced):
    """'<label>: N (a; b)' for the TS side (online-values.ts forcedFromOutput)."""
    if forced is None:
        return
    if forced:
        print(u"%s: %d (%s)" % (label, len(forced), u'; '.join(forced)))
    else:
        print(u"%s: 0" % label)
