import sys, scriptengine as script_engine, traceback

VISU_PATH = "{VISU_PATH}"
PAYLOAD_B64 = "{PAYLOAD_B64}"

# Payload: {elements: [uid | element name], dryRun}

try:
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    p = vu_decode_payload(PAYLOAD_B64)
    dry = bool(p.get(u"dryRun"))
    refs = p.get(u"elements") or []
    if not refs:
        raise ValueError("No elements given.")
    visu = vu_resolve_visu(primary_project, VISU_PATH, writable=True)
    targets = []
    seen = set()
    for r in refs:
        e = vu_find_element(visu, r)
        if vu_uid(e) in seen:
            raise ValueError("Element '%s' is listed twice." % r)
        seen.add(vu_uid(e))
        targets.append(e)
    removed = [{u"uid": vu_uid(e), u"name": vu_value(e.get_property("Element name")),
                u"typeName": _to_unicode(e.ReadOnlyElement.TypeName),
                u"elementName": _to_unicode(e.ReadOnlyElement.ElementName)} for e in targets]
    backup = None
    if not dry:
        backup = vu_backup(primary_project, visu)

        def apply_all():
            for e in targets:
                visu.visual_element_list.remove(e)
        vu_guarded(primary_project, visu, backup, apply_all)
        visu = vu_resolve_visu(primary_project, VISU_PATH, writable=True)
        primary_project.save()
    emit_result({
        u"path": vu_object_path(visu),
        u"dryRun": dry,
        u"saved": not dry,
        u"backup": backup,
        u"removed": removed,
        u"remaining": len(visu.visual_element_list),
        u"compileRecommended": not dry,
    })
    print("SCRIPT_SUCCESS: %d element(s) %s." % (len(removed), "planned for removal" if dry else "removed"))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
