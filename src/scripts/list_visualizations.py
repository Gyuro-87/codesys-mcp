import sys, scriptengine as script_engine, traceback

PARENT_PATH = "{PARENT_PATH}"


def _has_decl(decl):
    for line in decl.splitlines():
        s = line.split("//")[0].strip()
        if ":" in s and not s.upper().startswith("VAR"):
            return True
    return False


try:
    primary_project = require_project_open(PROJECT_FILE_PATH)
    root = primary_project
    if PARENT_PATH:
        root = find_object_by_path_robust(primary_project, PARENT_PATH, "parent")
        if root is None:
            raise ValueError("Parent not found: '%s'" % PARENT_PATH)
    items = []
    for o in root.get_children(True):
        if not vu_is_visu(o):
            continue
        try:
            decl = vu_read_interface(o)
        except Exception:
            decl = u""
        items.append({
            u"path": vu_object_path(o),
            u"name": _to_unicode(o.get_name()),
            u"guid": unicode(o.guid),
            u"elementCount": len(o.visual_element_list),
            u"hasInterface": _has_decl(decl),
        })
    emit_result({u"visualizations": items})
    print("SCRIPT_SUCCESS: %d visualization(s)." % len(items))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
