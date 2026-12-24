import sys, scriptengine as script_engine, traceback

# Run by shutdown_codesys before CODESYS exits: names the variables that stay
# forced on the PLC (forces survive a CODESYS exit, probe F6). Never logs in
# and never releases anything; any failure only means "unknown".

try:
    proj = script_engine.projects.primary
    app = None
    if proj is not None:
        app = proj.active_application
        if not app:
            for child in proj.get_children(True):
                if hasattr(child, 'is_application') and child.is_application:
                    app = child
                    break
    if app is not None:
        oa = with_executor(script_engine.online.create_online_application, app)
        ov_print_forced("Forced variables left on the PLC", ov_forced_if_logged_in(oa))
    print("SCRIPT_SUCCESS: forced check done.")
    sys.exit(0)
except Exception as e:
    print("DEBUG: forced check failed: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_SUCCESS: forced check skipped.")
    sys.exit(0)
