import sys, scriptengine as script_engine, traceback

PAYLOAD_B64 = "{PAYLOAD_B64}"

# Payload: {visualization: str (name or path), targets: ['WebVisu', 'TargetVisu'], dryRun: bool}
# Writes ViewSettings.StartVisu of the WebVisu / TargetVisu objects of the
# visualization's application (see _visu_utils, "start visualization").

try:
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    p = vu_decode_payload(PAYLOAD_B64)
    ref = _to_unicode(p.get(u"visualization") or u"").replace(u"\\", u"/").strip(u"/")
    targets = p.get(u"targets") or [u"WebVisu", u"TargetVisu"]
    dry = bool(p.get(u"dryRun"))
    if not ref:
        raise ValueError("visualization is empty.")

    if u"/" in ref:
        visu = vu_resolve_visu(primary_project, ref)
    else:
        hits = [v for v in vu_all_visus(primary_project) if v.get_name() == ref]
        if not hits:
            raise ValueError("Visualization '%s' does not exist." % ref)
        if len(hits) > 1:
            raise ValueError("Ambiguous visualization '%s': %s (pass the path)." % (ref, u", ".join([vu_object_path(h) for h in hits])))
        visu = hits[0]
    name = _to_unicode(visu.get_name())

    if vu_has_interface(vu_read_interface(visu)):
        raise ValueError(
            "'%s' has an interface and cannot be a start visualization (CODESYS: "
            "'the configured start visualization is not instantiated'). Use a visualization "
            "without interface, e.g. one that shows this one in a frame." % name)

    app = vu_application_of(visu)
    clients = vu_clients(app)
    missing = [t for t in targets if t not in clients]
    if missing:
        raise ValueError("%s not found below the Visualization Manager of '%s'." % (u", ".join(missing), vu_object_path(app)))

    changes = []
    for t in targets:
        before = vu_get_start(clients[t])
        after = before
        if not dry and before != name:
            after = vu_set_start(clients[t], name)
            if after != name:
                raise RuntimeError("%s StartVisu reads back '%s' after writing '%s'." % (t, after, name))
        changes.append({u"target": t, u"before": before, u"after": name if dry else after})

    saved = False
    if not dry and any([c[u"before"] != name for c in changes]):
        primary_project.save()
        saved = True
    emit_result({
        u"visualization": vu_object_path(visu),
        u"dryRun": dry,
        u"saved": saved,
        u"changes": changes,
    })
    print("SCRIPT_SUCCESS: start visualization %s." % ("planned" if dry else "set"))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
