import sys, scriptengine as script_engine, os, traceback

UNSAVED = "{UNSAVED}"

try:
    target = PROJECT_FILE_PATH.strip('"\'')
    if not os.path.isfile(target):
        raise RuntimeError("Project file not found: %s" % target)
    primary = script_engine.projects.primary
    previous = None
    released = None
    if primary is not None:
        if ps_norm(primary.path) == ps_norm(target):
            emit_result({u'opened': target, u'previous': None, u'already': True})
            print("SCRIPT_SUCCESS: Project already open.")
            sys.exit(0)
        previous = primary.path
        released = ps_release(primary, UNSAVED)
        primary.close()
    try:
        ps_open(target)
    except Exception as open_err:
        back = None
        if previous:
            try:
                ps_open(previous)
                back = previous
            except Exception as back_err:
                print("DEBUG: reopening %s failed: %s" % (previous, back_err))
        first = (u"%s" % open_err).strip().splitlines()
        raise RuntimeError("Could not open '%s': %s.%s" % (
            target, first[0].rstrip('.') if first else type(open_err).__name__,
            (" '%s' is open again." % back) if back else (" No project is open now." if previous else "")))
    emit_result({u'opened': target, u'previous': previous, u'released': released, u'already': False})
    print("SCRIPT_SUCCESS: Project opened.")
    sys.exit(0)
except SystemExit:
    raise
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
