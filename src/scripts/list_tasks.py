import sys, scriptengine as script_engine, traceback

APPLICATION_PATH = "{APPLICATION_PATH}"  # empty = active application

try:
    primary_project = require_project_open(PROJECT_FILE_PATH)
    app = tk_application(primary_project, APPLICATION_PATH)
    tc = tk_task_config(app)
    tasks = [tk_describe(t) for t in tk_tasks(tc)]
    emit_result({u'application': _to_unicode(app.get_name()), u'hasTaskConfiguration': tc is not None, u'tasks': tasks})
    print("SCRIPT_SUCCESS: %d task(s) listed." % len(tasks))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
