import sys, scriptengine as script_engine, os, traceback

# create_boot_application (0.24.0, dev/SPEC_RELIABILITY.md step 2, probe V4,
# T5/T6). Online, logged in: online_app.create_boot_application() saves the
# code RUNNING ON THE PLC as the boot application (V4: also when the project
# differs; the application keeps running, no dialog). So the project code is
# compared with the PLC code first (compare_plc_code) and a difference, or a
# comparison that is not possible, is refused unless FROM_PLC_CODE: the boot
# application is never made from the old code without saying so.

FROM_PLC_CODE = "{FROM_PLC_CODE}" == "true"
# Gate: {"mode": "preview"|"run", "expected": {"target": {...}, "state": "..."}}
GATE_B64 = "{GATE_B64}"


def _code_check(target_app, online_app):
    """compare_plc_code of the application, or a 'not compared' result."""
    try:
        om, lm = ol_internals()
    except Exception as e:
        return {u'same': None, u'reason': u'the IDE internals are not available (%s)' % e}
    ioa = om.GetApplication(target_app.guid)
    if ioa is None or not ioa.IsLoggedIn:
        return {u'same': None, u'reason': u'not logged in'}
    return compare_plc_code(target_app, ioa, lm)


def _source_text(res):
    if res.get(u'same') is True:
        return u'the PLC code, which is the project code'
    if res.get(u'same') is False:
        return u'the PLC code, which DIFFERS from the project (fromPlcCode)'
    return u'the PLC code, not compared with the project (%s; fromPlcCode)' % res.get(u'reason', u'?')


def _refusal(res):
    if res.get(u'same') is False:
        return (u"The PLC runs other code than the project: the boot application would save the PLC code, "
                u"not the project. Download the project with download_to_device (it creates the boot application), "
                u"or pass fromPlcCode: true to save the code running on the PLC. Nothing was changed.")
    return (u"The project code could not be compared with the PLC code (%s), so it is unknown which code the boot "
            u"application would hold. Pass fromPlcCode: true to save the code running on the PLC anyway. "
            u"Nothing was changed." % res.get(u'reason', u'?'))


try:
    print("DEBUG: create_boot_application: Project='%s' fromPlcCode=%s" % (PROJECT_FILE_PATH, FROM_PLC_CODE))
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    online_app, target_app = ensure_online_connection(primary_project)
    app_name = getattr(target_app, 'get_name', lambda: "Unknown")()
    if not ot_logged_in(online_app):
        raise RuntimeError("Not logged in to the PLC. Call connect_to_device first.")
    if not hasattr(online_app, 'create_boot_application'):
        raise RuntimeError("This CODESYS has no online create_boot_application.")

    gate = ot_decode(GATE_B64)
    if not gate:
        raise ValueError("Gated action without gate data.")

    res = _code_check(target_app, online_app)
    print("DEBUG: code check: %s" % res)
    if res.get(u'same') is not True and not FROM_PLC_CODE:
        raise RuntimeError(_refusal(res))

    if gate.get(u'mode') == u'preview':
        info = ot_gate_info(primary_project, target_app, online_app)
        emit_result({u'gate': info, u'preview': {
            u'action': u'create boot application',
            u'codeSource': _source_text(res),
            u'codeSame': res.get(u'same'),
        }})
        print("SCRIPT_SUCCESS: preview.")
        sys.exit(0)

    # Right before the action: same target and state as in the preview, and
    # the same answer of the code check (the PLC code may have changed).
    ot_check(primary_project, target_app, online_app, gate.get(u'expected'))
    res2 = _code_check(target_app, online_app)
    if res2.get(u'same') is not True and not FROM_PLC_CODE:
        print("GATE_REFUSED: the PLC code changed since the preview; %s" % _refusal(res2))
        raise RuntimeError(_refusal(res2))

    with_executor(online_app.create_boot_application)
    print("Application: %s" % app_name)
    print("Boot application: created from %s" % _source_text(res2))
    print("State After: %s" % ot_state(online_app))
    print("SCRIPT_SUCCESS: Boot application created.")
    sys.exit(0)
except Exception as e:
    detailed_error = traceback.format_exc()
    print("Error creating the boot application for project %s: %s\n%s" % (PROJECT_FILE_PATH, e, detailed_error))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
