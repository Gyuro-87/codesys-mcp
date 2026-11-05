import sys, scriptengine as script_engine, traceback

VISU_PATH = "{VISU_PATH}"
PAYLOAD_B64 = "{PAYLOAD_B64}"

# Payload: {interface?: str, dryRun: bool}

try:
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    p = vu_decode_payload(PAYLOAD_B64)
    dry = bool(p.get(u"dryRun"))
    decl = p.get(u"interface")
    norm = VISU_PATH.replace("\\", "/").strip("/")
    if "/" not in norm:
        raise ValueError("Path must include the parent, e.g. 'Application/VIS_Main'.")
    parent_path, name = norm.rsplit("/", 1)
    parent = find_object_by_path_robust(primary_project, parent_path, "parent")
    if parent is None:
        raise ValueError("Parent not found: '%s'" % parent_path)
    if not hasattr(parent, "create_visualobject"):
        raise TypeError("'%s' cannot hold visualizations (use the application or a folder below it)." % parent_path)
    for c in parent.get_children(False):
        if c.get_name() == name:
            raise ValueError("'%s' already exists." % norm)
    for v in vu_all_visus(primary_project):
        if v.get_name() == name:
            raise ValueError("A visualization named '%s' already exists at '%s'." % (name, vu_object_path(v)))

    saved = False
    path = norm
    if not dry:
        visu = parent.create_visualobject(name)
        if decl:
            visu = vu_write_interface(primary_project, visu, decl)
        primary_project.save()
        saved = True
        path = vu_object_path(visu)
    emit_result({
        u"path": path,
        u"dryRun": dry,
        u"saved": saved,
        u"interface": vu_normalize_decl(decl) if decl else u"",
        u"compileRecommended": not dry,
    })
    print("SCRIPT_SUCCESS: visualization '%s' %s." % (norm, "planned" if dry else "created"))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
