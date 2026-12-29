import sys, scriptengine as script_engine, traceback

# Warm / cold reset of the application (0.25.0, dev/SPEC_DIAGNOSTICS.md 3.1).
# Probes P5, P6, P8 (SP20 P5, Control Win): online_app.reset(ResetOption.X)
# through with_executor runs without a dialog; the application stays stopped,
# the exception bit (operation_state 32) is cleared. Warm keeps RETAIN and
# PERSISTENT, cold keeps PERSISTENT only. Both remove EVERY active force.
# Halted on a breakpoint (application_state halt_on_bp): refused, no forced
# kill in this version. Origin is never offered.

RESET_MODE = "{RESET_MODE}"
# Gate: {"mode": "preview"|"run", "expected": {"target": {...}, "state": "..."}}
GATE_B64 = "{GATE_B64}"


def _ra_exception(oa):
    try:
        return bool(int(with_executor(lambda: oa.operation_state)) & 32)
    except Exception:
        return None


class ResetRefused(Exception):
    pass


def _ra_refuse_breakpoint(state):
    if state == u'halt_on_bp':
        raise ResetRefused(
            u"the application is halted on a breakpoint. Remove the breakpoint and "
            u"continue (or stop) the application in the IDE first; a reset that kills the halted "
            u"cycle is not offered")


try:
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    mode = RESET_MODE.lower()
    if mode not in ('warm', 'cold'):
        raise ValueError("Invalid mode '%s': warm or cold." % RESET_MODE)

    online_app, target_app = ensure_online_connection(primary_project)
    if not ot_logged_in(online_app):
        raise RuntimeError("Not logged in to the PLC. Call connect_to_device first.")

    gate = ot_decode(GATE_B64)
    if not gate:
        raise ValueError("Gated action without gate data.")
    if gate.get(u'mode') == u'preview':
        info = ot_gate_info(primary_project, target_app, online_app)
        _ra_refuse_breakpoint(info[u'state'])
        emit_result({u'gate': info, u'preview': {
            u'resetMode': _to_unicode(mode),
            u'stateNow': info[u'state'],
            u'exceptionActive': _ra_exception(online_app),
            u'forcesRemoved': info[u'forced'],
        }})
        print("SCRIPT_SUCCESS: preview.")
        sys.exit(0)

    # Right before the action: same target and state as in the preview.
    ot_check(primary_project, target_app, online_app, gate.get(u'expected'))
    before = ot_state(online_app)
    _ra_refuse_breakpoint(before)
    forced = ot_forced(online_app)

    option = script_engine.ResetOption.Warm if mode == 'warm' else script_engine.ResetOption.Cold
    with_executor(online_app.reset, option)

    after = ot_state(online_app)
    exc = _ra_exception(online_app)
    print("Reset: %s" % mode)
    print("State Before: %s" % before)
    print("State After: %s" % after)
    print("Exception Active: %s" % ('unknown' if exc is None else ('yes' if exc else 'no')))
    ov_print_forced("Forces removed by the reset", forced)
    print("SCRIPT_SUCCESS: %s reset executed." % mode)
    sys.exit(0)
except ResetRefused as e:
    print("SCRIPT_ERROR: Refused: %s. Nothing was changed." % e)
    sys.exit(1)
except Exception as e:
    print("Error executing the %s reset for project %s: %s\n%s" % (RESET_MODE, PROJECT_FILE_PATH, e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
