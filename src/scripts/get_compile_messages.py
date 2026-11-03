import sys, scriptengine as script_engine, os, traceback

# Reads the messages currently in the store (from the last build) without
# triggering a new one. Categories and collection come from the
# _message_store helper: the active categories alone are not enough, because
# get_message_categories() only lists categories that already had a message
# in this session, and get_message_objects() without a category reads the
# Script Messages category only.

try:
    print("DEBUG: get_compile_messages script: Project='%s'" % PROJECT_FILE_PATH)
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    project_name = os.path.basename(PROJECT_FILE_PATH)

    categories = compile_message_categories(script_engine)
    print("DEBUG: %d message categories will be scanned" % len(categories))
    messages, meta = collect_compile_messages(script_engine, categories)
    emit_compile_messages(messages, meta)

    print("In Project: %s" % project_name)
    print("Message Count: %d" % len(messages))
    print("Build category read: %s" % meta.get(u'build_category_read'))
    print("SCRIPT_SUCCESS: Compile messages retrieved.")
    sys.exit(0)
except Exception as e:
    detailed_error = traceback.format_exc()
    error_message = "Error getting compile messages for project %s: %s\n%s" % (PROJECT_FILE_PATH, e, detailed_error)
    print(error_message)
    print("SCRIPT_ERROR: %s" % error_message)
    sys.exit(1)
