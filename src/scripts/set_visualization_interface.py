import sys, scriptengine as script_engine, traceback

VISU_PATH = "{VISU_PATH}"
PAYLOAD_B64 = "{PAYLOAD_B64}"

# Payload: {declaration?: str (omitted = read only), dryRun: bool}

try:
    p = vu_decode_payload(PAYLOAD_B64)
    dry = bool(p.get(u"dryRun"))
    decl = p.get(u"declaration")
    # Read mode gets the read-only helper set (require_project_open only),
    # write mode the read-write set (ensure_project_open only).
    if decl is None:
        primary_project = require_project_open(PROJECT_FILE_PATH)
    else:
        primary_project = ensure_project_open(PROJECT_FILE_PATH)
    visu = vu_resolve_visu(primary_project, VISU_PATH, writable=decl is not None)
    old = vu_read_interface(visu)
    result = {
        u"path": vu_object_path(visu),
        u"dryRun": dry,
        u"old": old,
        u"new": old,
        u"changed": False,
        u"saved": False,
        u"backup": None,
        u"refreshedFrames": [],
        u"compileRecommended": False,
    }
    if decl is not None:
        new = vu_normalize_decl(decl)
        result[u"new"] = new
        result[u"changed"] = new.replace(u"\r\n", u"\n").strip() != old.replace(u"\r\n", u"\n").strip()
        if result[u"changed"] and not dry:
            result[u"backup"] = vu_backup(primary_project, visu)
            name = visu.get_name()

            def apply_all():
                vu_write_interface(primary_project, visu, new)
                result[u"refreshedFrames"] = vu_refresh_frames_for(primary_project, name)
            vu_guarded(primary_project, visu, result[u"backup"], apply_all)
            primary_project.save()
            result[u"saved"] = True
            result[u"compileRecommended"] = True
    emit_result(result)
    print("SCRIPT_SUCCESS: interface of '%s' processed." % VISU_PATH)
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
