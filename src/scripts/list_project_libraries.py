import sys, scriptengine as script_engine, os, traceback, json

# Library references are NOT child objects of a Library Manager:
# get_children() on it returns nothing. They live in its `references`
# property (ScriptLibManObject; one entry per reference with name,
# namespace, is_placeholder, effective_resolution, ...). A project can hold
# several Library Managers: one per application (e.g.
# Device/Plc Logic/Application/Library Manager in a CODESYS Control Win V3
# x64 project) and one at the project root (POU pool). All are listed.
# The reference reader is in _libman_utils.py (shared with mirror_collect).

try:
    print("DEBUG: list_project_libraries script: Project='%s'" % PROJECT_FILE_PATH)
    primary_project = ensure_project_open(PROJECT_FILE_PATH)

    managers = []
    for obj in primary_project.get_children(True):
        if _lm_attr(obj, 'is_libman'):
            managers.append(obj)
    print("DEBUG: %d Library Manager object(s) found" % len(managers))

    libraries = []
    for lm in managers:
        owner = _owner_path(lm)
        refs = _lm_attr(lm, 'references')
        if refs is None:
            print("WARN: Library Manager under '%s' has no 'references' property" % owner)
            continue
        count = 0
        for ref in refs:
            libraries.append(lm_describe_reference(ref, owner))
            count += 1
        print("DEBUG: Library Manager '%s': %d reference(s)" % (owner, count))

    libs_json = json.dumps({u'managers': len(managers), u'libraries': libraries},
                           ensure_ascii=False, default=_json_default)
    if isinstance(libs_json, unicode):
        libs_json = libs_json.encode('utf-8')
    sys.stdout.write("### LIBRARIES_START ###\n")
    sys.stdout.write(libs_json)
    sys.stdout.write("\n### LIBRARIES_END ###\n")
    sys.stdout.flush()
    print("Library Count: %d" % len(libraries))
    print("SCRIPT_SUCCESS: Project libraries listed.")
    sys.exit(0)
except Exception as e:
    detailed_error = traceback.format_exc()
    error_message = "Error listing libraries for project %s: %s\n%s" % (PROJECT_FILE_PATH, e, detailed_error)
    print(error_message)
    print("SCRIPT_ERROR: %s" % error_message)
    sys.exit(1)
