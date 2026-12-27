import sys, scriptengine as script_engine, os, traceback

UNSAVED = "{UNSAVED}"

try:
    target = PROJECT_FILE_PATH.strip('"\'')
    primary = script_engine.projects.primary
    if primary is None:
        raise RuntimeError("No project is open.")
    if ps_norm(primary.path) != ps_norm(target):
        raise RuntimeError("The open project is '%s', not '%s'; nothing was closed." % (primary.path, target))
    released = ps_release(primary, UNSAVED)
    path = primary.path
    primary.close()
    emit_result({u'closed': path, u'released': released})
    print("SCRIPT_SUCCESS: Project closed.")
    sys.exit(0)
except SystemExit:
    raise
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
