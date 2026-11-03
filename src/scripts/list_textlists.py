import sys, scriptengine as script_engine, traceback

PARENT_PATH = "{PARENT_PATH}"

try:
    primary_project = require_project_open(PROJECT_FILE_PATH)
    if PARENT_PATH:
        start = tl_resolve(primary_project, PARENT_PATH, "parent object")
        candidates = [start] + list(start.get_children(True))
    else:
        candidates = list(primary_project.get_children(True))

    gguid = tl_global_guid(primary_project)
    items = []
    for obj in candidates:
        if not tl_is_textlist(obj):
            continue
        is_global = False
        if gguid is not None:
            try:
                is_global = (obj.guid == gguid)
            except Exception:
                is_global = False
        items.append({
            u"name": _to_unicode(obj.get_name()),
            u"path": tl_object_path(obj),
            u"languages": tl_languages(obj),
            u"rowCount": tl_row_count(obj),
            u"isGlobal": is_global,
        })

    items.sort(key=lambda x: x[u"path"].lower())
    emit_result({u"textlists": items, u"count": len(items)})
    print("SCRIPT_SUCCESS: %d text list(s) found." % len(items))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
