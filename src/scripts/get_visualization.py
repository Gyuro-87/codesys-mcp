import sys, scriptengine as script_engine, traceback

VISU_PATH = "{VISU_PATH}"

try:
    primary_project = require_project_open(PROJECT_FILE_PATH)
    visu = vu_resolve_visu(primary_project, VISU_PATH)
    elems = []
    for i, e in enumerate(vu_elements(visu)):
        elems.append(vu_element_json(e, i))
    emit_result({
        u"path": vu_object_path(visu),
        u"name": _to_unicode(visu.get_name()),
        u"guid": unicode(visu.guid),
        u"interface": vu_read_interface(visu),
        u"elements": elems,
    })
    print("SCRIPT_SUCCESS: %d element(s)." % len(elems))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
