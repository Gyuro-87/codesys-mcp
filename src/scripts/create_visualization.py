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
        cands = find_object_candidates(primary_project, parent_path)
        if len(cands) > 1:
            raise ValueError("Ambiguous parent '%s': %s" % (parent_path, u", ".join([vu_object_path(c) for c in cands])))
        raise ValueError("Parent not found: '%s'" % parent_path)
    # Folders have no create_visualobject: create under the application and
    # move the new object into the folder.
    creator = parent
    if not hasattr(parent, "create_visualobject"):
        creator = None
        if getattr(parent, "is_folder", False):
            cur = parent
            while cur is not None:
                if getattr(cur, "is_application", False):
                    creator = cur
                    break
                cur = getattr(cur, "parent", None)
        if creator is None or not hasattr(creator, "create_visualobject"):
            raise TypeError("'%s' cannot hold visualizations (use the application or a folder below it)." % parent_path)
    for c in parent.get_children(False):
        if c.get_name() == name:
            raise ValueError("'%s' already exists." % norm)
    for v in vu_all_visus(primary_project):
        if v.get_name() == name:
            raise ValueError("A visualization named '%s' already exists at '%s'." % (name, vu_object_path(v)))

    saved = False
    path = norm
    app = vu_application_of(creator)
    had_clients = bool(vu_clients(app))
    start = None
    if not dry:
        # Every step that can fail runs inside this try; the except branch
        # removes the object and re-raises, so save() below only runs after a
        # fully successful creation.
        try:
            visu = creator.create_visualobject(name)
            if creator is not parent:
                visu.move(parent, -1)  # unsorted parents need index -1
                moved = [c for c in parent.get_children(False) if c.get_name() == name]
                if not moved:
                    raise RuntimeError("New visualization not found in '%s' after the move." % parent_path)
                visu = moved[0]
            if decl:
                visu = vu_write_interface(primary_project, visu, decl)
        except Exception as e:
            # No half-made object may stay behind. Look it up again by name
            # (unique project-wide, checked above): after a move or a replace
            # import the 'visu' reference can be stale.
            try:
                left = [v for v in vu_all_visus(primary_project) if v.get_name() == name]
                for c in left:
                    c.remove()
                note = "the new visualization was removed again" if left else "nothing was created"
            except Exception as re_err:
                note = "CLEANUP FAILED (%s); delete '%s' manually" % (re_err, name)
            raise RuntimeError("%s (%s)" % (e, note))
        # reached only when create + move + interface all succeeded.
        # The first visualization of an application creates the Visualization
        # Manager and becomes its start visualization, even with an interface
        # (a compile error). Clear it in that case; otherwise just report it.
        try:
            clients = vu_clients(app)
            picked = sorted([k for k, c in clients.items() if vu_get_start(c) == name])
            if picked:
                if decl and vu_has_interface(decl):
                    for k in picked:
                        vu_set_start(clients[k], u"")
                    start = {u"action": u"cleared", u"targets": picked}
                else:
                    start = {u"action": u"set_by_codesys", u"targets": picked}
            elif not had_clients and clients:
                start = {u"action": u"unchanged", u"targets": []}
        except Exception as st_err:
            start = {u"action": u"unknown", u"targets": [], u"error": _to_unicode(st_err)}
        primary_project.save()
        saved = True
        path = vu_object_path(visu)
    emit_result({
        u"path": path,
        u"dryRun": dry,
        u"saved": saved,
        u"interface": vu_normalize_decl(decl) if decl else u"",
        u"compileRecommended": not dry,
        u"startVisualization": start,
    })
    print("SCRIPT_SUCCESS: visualization '%s' %s." % (norm, "planned" if dry else "created"))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
