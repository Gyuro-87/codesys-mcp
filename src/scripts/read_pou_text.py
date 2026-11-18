import sys, scriptengine as script_engine, traceback

# Exact text (no trimming) and SHA-256 hash of the declaration and
# implementation of one object, optionally with its textual descendants
# (methods, property accessors, actions). Backs get_pou_code and the read
# phase of replace_in_pou. A section the object does not have is null.

POU_FULL_PATH = "{POU_FULL_PATH}"
INCLUDE_CHILDREN = "{INCLUDE_CHILDREN}"  # '1' / '0'

try:
    # Opens the project if a mutator flow included ensure_project_open,
    # otherwise refuses to switch (require_project_open).
    _open = globals().get('ensure_project_open') or globals().get('require_project_open')
    primary_project = _open(PROJECT_FILE_PATH)
    if not POU_FULL_PATH:
        raise ValueError("POU path empty.")
    target = find_object_by_path_robust(primary_project, POU_FULL_PATH, "target object")
    if target is None:
        raise ValueError("Object not found: %s" % POU_FULL_PATH)

    entry = pt_entry(target, POU_FULL_PATH)
    children = []
    if INCLUDE_CHILDREN == '1':
        pt_collect_children(target, POU_FULL_PATH, children)
    entry[u'children'] = children

    emit_result(entry)
    print("SCRIPT_SUCCESS: Text read for %s." % POU_FULL_PATH)
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
