import sys, scriptengine as script_engine, traceback

PARENT_PATH = "{PARENT_PATH}"

try:
    primary_project = require_project_open(PROJECT_FILE_PATH)
    root = primary_project
    if PARENT_PATH:
        root = find_object_by_path_robust(primary_project, PARENT_PATH, "parent")
        if root is None:
            raise ValueError("Parent not found: '%s'" % PARENT_PATH)
    items = []
    starts = {}  # application path -> {'WebVisu': name, 'TargetVisu': name}
    for o in root.get_children(True):
        if not vu_is_visu(o):
            continue
        try:
            decl = vu_read_interface(o)
        except Exception:
            decl = u""
        app = vu_application_of(o)
        app_path = vu_object_path(app) if app is not None else u""
        if app is not None and app_path not in starts:
            try:
                starts[app_path] = vu_start_map(app)
            except Exception as st_err:
                print("WARN: start visualization unreadable: %s" % st_err)
                starts[app_path] = {}
        name = _to_unicode(o.get_name())
        items.append({
            u"path": vu_object_path(o),
            u"name": name,
            u"guid": unicode(o.guid),
            u"elementCount": len(o.visual_element_list),
            u"hasInterface": vu_has_interface(decl),
            u"startFor": sorted([k for k, v in starts.get(app_path, {}).items() if v == name]),
        })
    emit_result({u"visualizations": items, u"start": starts})
    print("SCRIPT_SUCCESS: %d visualization(s)." % len(items))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
