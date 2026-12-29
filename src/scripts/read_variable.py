import sys, scriptengine as script_engine, os, traceback

VARIABLE_PATH = "{VARIABLE_PATH}"


class ReadRefused(Exception):
    """Refused before or by the read; the message is the whole answer."""
    pass

try:
    print("DEBUG: read_variable script: Variable='%s', Project='%s'" % (VARIABLE_PATH, PROJECT_FILE_PATH))
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    if not VARIABLE_PATH:
        raise ValueError("Variable path empty.")

    online_app, target_app = ensure_online_connection(primary_project)
    app_name = getattr(target_app, 'get_name', lambda: "Unknown")()

    # CODESYS V3 path conventions:
    #   - Qualified GVL access:  'GVL_Name.varname'   (NOT 'Application.GVL_Name.varname')
    #   - Program-local access:  'PRG_Name.varname'
    #   - Struct member access:  '...stFrame.member.aRois[0].iValueMm'
    # Read routes through with_executor for the same Stack-empty
    # safety the other online ops use.
    value_repr = None
    var_type = None
    raw_repr = None

    # Arrays, ranges ('GVL.a[3..7]') and structures: expand with the compiler
    # model, check the bounds before reading, read all elements with one
    # read_values call (V1-V3). Elementary values are read as before.
    plan = None
    res = None
    cc = None
    scope = None
    try:
        _om, _lm = ol_internals()
        cc = _lm.GetCompileContext(target_app.guid)
        scope = cc.CreateGlobalScope() if cc is not None else None
    except Exception as e:
        print("DEBUG: compiler model not available: %s" % e)
    try:
        res = vr_resolve(cc, scope, VARIABLE_PATH)
        if res is not None:
            plan = vr_plan(cc, scope, res)
            if plan is None:
                var_type = vr_typename(res['type'], scope)
    except ValueError as e:
        raise ReadRefused(_to_unicode(str(e)))

    if plan is not None and not plan['leaves']:
        raise ReadRefused(u"%s. Nothing readable as a whole; read single variables." % plan['header'])
    if plan is not None:
        paths = [p for p, _t in plan['leaves']]
        try:
            values = list(with_executor(online_app.read_values, tuple(paths)))
        except Exception as e:
            raise ReadRefused(u"Reading the %d element(s) failed: %s (one bad element fails the whole read and CODESYS does not name it; the project code may differ from the PLC code)." % (len(paths), _to_unicode(str(e))))
        if len(values) != len(paths):
            raise RuntimeError(u"read_values returned %d value(s) for %d element(s)." % (len(values), len(paths)))
        elements = [{u"path": p, u"type": t, u"value": _to_unicode(unicode(v) if not isinstance(v, unicode) else v)}
                    for (p, t), v in zip(plan['leaves'], values)]
        emit_result({
            u"variable": _to_unicode(VARIABLE_PATH),
            u"value": None,
            u"type": None,
            u"raw": None,
            u"application": _to_unicode(app_name),
            u"header": plan['header'],
            u"elements": elements,
            u"total": plan['total'],
        })
        print("SCRIPT_SUCCESS: %d element(s) read." % len(elements))
        sys.exit(0)

    if hasattr(online_app, 'read_value'):
        try:
            result = with_executor(online_app.read_value, VARIABLE_PATH)
        except Exception as e:
            # Only the CODESYS reason (e.g. "invalid area or area offset" for a
            # name that is not a variable), not the traceback.
            raise ReadRefused(u"Reading '%s' failed: %s" % (_to_unicode(VARIABLE_PATH), _to_unicode(str(e)).strip()))
        if result is not None:
            raw_repr = _to_unicode(repr(result))
            if hasattr(result, 'value'):
                value_repr = _to_unicode(unicode(result.value) if not isinstance(result.value, unicode) else result.value)
                if hasattr(result, 'type') and var_type is None:
                    var_type = _to_unicode(str(result.type))
            else:
                value_repr = _to_unicode(unicode(result) if not isinstance(result, unicode) else result)
        print("DEBUG: read_value returned (truncated): %s" % (value_repr[:200] if value_repr else None))
    elif hasattr(online_app, 'read'):
        result = with_executor(online_app.read, VARIABLE_PATH)
        if result is not None:
            value_repr = _to_unicode(unicode(result) if not isinstance(result, unicode) else result)
            raw_repr = _to_unicode(repr(result))
        print("DEBUG: read returned (truncated): %s" % (value_repr[:200] if value_repr else None))
    else:
        raise TypeError("Online application does not support read_value() or read().")

    emit_result({
        u"variable": _to_unicode(VARIABLE_PATH),
        u"value": value_repr,
        u"type": var_type,
        u"raw": raw_repr,
        u"application": _to_unicode(app_name),
    })

    print("SCRIPT_SUCCESS: Variable read successfully.")
    sys.exit(0)
except ReadRefused as e:
    # Path / bounds check (_var_resolve) or the batch read: nothing partial.
    print("READ_ERROR: %s" % e.args[0])
    print("SCRIPT_ERROR: %s" % e.args[0])
    sys.exit(1)
except Exception as e:
    detailed_error = traceback.format_exc()
    error_message = "Error reading variable '%s' in project %s: %s\n%s" % (VARIABLE_PATH, PROJECT_FILE_PATH, e, detailed_error)
    print(error_message)
    print("SCRIPT_ERROR: %s" % error_message)
    sys.exit(1)
