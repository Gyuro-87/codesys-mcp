import sys, scriptengine as script_engine, traceback

# write_variable, force_variable, release_force and list_forced_variables.
# Payload (base64 JSON): {"action": "write"|"force"|"release"|"list",
#   "items": [{"path", "value"}], "paths": [...], "all": bool, "restore": bool}
PAYLOAD_B64 = "{PAYLOAD_B64}"
# Gate (write / force / release): {"mode": "preview"|"run", "expected": {...}}; empty for list.
GATE_B64 = "{GATE_B64}"
ACTION = u''

try:
    payload = ov_decode_payload(PAYLOAD_B64)
    ACTION = _to_unicode(payload.get(u'action'))
    print("DEBUG: online_values: action='%s' Project='%s'" % (ACTION, PROJECT_FILE_PATH))
    if ACTION == u'list':
        primary_project = require_project_open(PROJECT_FILE_PATH)
    else:
        primary_project = ensure_project_open(PROJECT_FILE_PATH)
    online_app, target_app = ensure_online_connection(primary_project)
    app_name = _to_unicode(getattr(target_app, 'get_name', lambda: u"Unknown")())
    ov_require_login(online_app)
    gate = ot_decode(GATE_B64)
    preview = gate.get(u'mode') == u'preview'
    gate_info = None
    if ACTION != u'list':
        if not gate:
            raise ValueError(u"Gated action without gate data.")
        if preview:
            gate_info = ot_gate_info(primary_project, target_app, online_app)
        else:
            # Right before the action: same target and state as in the preview.
            ot_check(primary_project, target_app, online_app, gate.get(u'expected'))

    if ACTION in (u'write', u'force'):
        result = ov_set(online_app, ov_items(payload), str(ACTION), preview)
    elif ACTION == u'release':
        release_all = bool(payload.get(u'all'))
        paths = [_to_unicode(p).strip() for p in (payload.get(u'paths') or []) if _to_unicode(p).strip()]
        if release_all == bool(paths):
            raise ValueError(u"Give either variablePaths or all: true.")
        if len(paths) > OV_MAX_ITEMS:
            raise ValueError(u"At most %d variables per call." % OV_MAX_ITEMS)
        result = ov_release(online_app, paths, release_all, bool(payload.get(u'restore')), preview)
    elif ACTION == u'list':
        result = ov_list_state(online_app)
    else:
        raise ValueError(u"Unknown action '%s'." % ACTION)

    result[u'application'] = app_name
    if preview:
        result = {u'gate': gate_info, u'preview': result}
    emit_result(result)
    print("SCRIPT_SUCCESS: %s done." % ACTION)
    sys.exit(0)
except Exception as e:
    detailed_error = traceback.format_exc()
    print("Error (%s) in project %s: %s\n%s" % (ACTION, PROJECT_FILE_PATH, ov_err(e), detailed_error))
    print("SCRIPT_ERROR: %s." % ov_err(e))
    sys.exit(1)
