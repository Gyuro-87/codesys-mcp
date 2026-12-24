# Target of an online action and the gate check before it (0.21.0).
#
# Needs _text_utils and ensure_online_connection (with_executor).
# Probe facts, SP20 P5 (dev/SPEC_ONLINE_SAFETY.md 3.7):
# - G1: device name / GUID / identification, node address (get_address),
#   gateway and application name / GUID are readable without a login.
# - G2: simulation mode is get_simulation_mode() (there is no
#   is_simulation_mode); a value that cannot be read is 'unknown'.
# - G5: without a login application_state is 'none' and the forced list is
#   EMPTY (not an error): forces are unknown then, never "0".
#
# A gated script gets GATE_B64 = base64 JSON {"mode": "preview"|"run",
# "expected": {"target": {...}, "state": "..."}}. In run mode ot_check
# compares target and state right before the action and raises with the
# marker GATE_REFUSED (the TS side answers with a new preview).


def ot_decode(b64):
    import json, System
    if not b64:
        return {}
    return json.loads(System.Text.Encoding.UTF8.GetString(System.Convert.FromBase64String(b64)))


def _ot_call(obj, name):
    try:
        v = getattr(obj, name)
        return v() if callable(v) else v
    except Exception:
        return None


def ot_device(primary_project):
    for child in primary_project.get_children(True):
        if hasattr(child, 'set_gateway_and_address'):
            return child
    return None


def ot_gateway_address(g):
    """'host:port' of a TCP/IP gateway from config_params {0: host, 1: port}; u'' if unknown."""
    try:
        cp = g.config_params
        vals = dict((int(k), cp[k]) for k in cp.Keys)  # keys are .NET longs (0L, 1L)
        host = vals.get(0)
        port = vals.get(1)
        if host is None:
            return u''
        return u'%s:%s' % (_to_unicode(host), port) if port is not None else _to_unicode(host)
    except Exception:
        return u''


def ot_target(primary_project, target_app):
    """Identity of the target, offline readable (G1)."""
    import scriptengine as se
    dev = ot_device(primary_project)
    t = {u'project': _to_unicode(primary_project.path)}
    t[u'device'] = _to_unicode(_ot_call(dev, 'get_name')) if dev is not None else u''
    t[u'deviceType'] = _to_unicode(_ot_call(dev, 'get_device_identification')) if dev is not None else u''
    t[u'node'] = _to_unicode(_ot_call(dev, 'get_address')) if dev is not None else u''
    gw_name = u''
    gw_addr = u''
    gw_guid = _ot_call(dev, 'get_gateway') if dev is not None else None
    if gw_guid is not None:
        try:
            for g in se.online.gateways:
                if g.guid == gw_guid:
                    gw_name = _to_unicode(g.name)
                    gw_addr = ot_gateway_address(g)
                    break
        except Exception:
            pass
    t[u'gateway'] = gw_name
    # The name is free text and the GUID of the default gateway is the same in
    # every installation; the address tells where the gateway (and so node
    # 0001, its local runtime) really is (0.22.0 probe).
    t[u'gatewayAddress'] = gw_addr
    t[u'application'] = _to_unicode(_ot_call(target_app, 'get_name'))
    t[u'applicationGuid'] = _to_unicode(_ot_call(target_app, 'guid'))
    sim = _ot_call(dev, 'get_simulation_mode') if dev is not None else None
    t[u'simulation'] = bool(sim) if sim is not None else u'unknown'
    return t


def ot_logged_in(oa):
    try:
        return bool(with_executor(lambda: oa.is_logged_in))
    except Exception:
        return False


def ot_state(oa):
    """Application state ('run', 'stop', ...) or 'unknown' without a login (G5)."""
    if not ot_logged_in(oa):
        return u'unknown'
    try:
        s = _to_unicode(with_executor(lambda: oa.application_state)).lower()
        return s if s and s != u'none' else u'unknown'
    except Exception:
        return u'unknown'


def ot_forced(oa):
    """Forced expressions, or None when not logged in (an empty list then means nothing)."""
    if not ot_logged_in(oa):
        return None
    try:
        return [_to_unicode(x) for x in (with_executor(oa.get_forced_expressions) or [])]
    except Exception:
        return None


def ot_gate_info(primary_project, target_app, oa):
    return {u'target': ot_target(primary_project, target_app), u'state': ot_state(oa),
            u'loggedIn': ot_logged_in(oa), u'forced': ot_forced(oa)}


def ot_check(primary_project, target_app, oa, expected):
    """Raise GATE_REFUSED when target or state differ from the preview."""
    if not expected:
        raise RuntimeError(u"GATE_REFUSED: no preview data for the check")
    want = expected.get(u'target') or {}
    now = ot_target(primary_project, target_app)
    for k in sorted(set(want.keys()) | set(now.keys())):
        a = _to_unicode(want.get(k))
        b = _to_unicode(now.get(k))
        if a != b:
            raise RuntimeError(u"GATE_REFUSED: target changed since the preview: %s %s -> %s" % (k, a or u'?', b or u'?'))
    ws = _to_unicode(expected.get(u'state') or u'unknown')
    ns = ot_state(oa)
    if ws != u'unknown' and ns != ws:
        raise RuntimeError(u"GATE_REFUSED: application state changed since the preview: %s -> %s" % (ws, ns))
    return now
