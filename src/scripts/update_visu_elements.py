import sys, scriptengine as script_engine, traceback

VISU_PATH = "{VISU_PATH}"
PAYLOAD_B64 = "{PAYLOAD_B64}"

# Payload: {updates: [{element: uid|name, label, props: {path: value},
#            frame?: {references?, params?}, removeActions?: [{event, index, type}],
#            addActions?: [...]}], dryRun}
# Order per element: props, frame, removeActions, addActions. removeActions
# indexes refer to the state before the call.
# Only the given fields change; everything else on the element and the other
# elements stays untouched.

try:
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    p = vu_decode_payload(PAYLOAD_B64)
    dry = bool(p.get(u"dryRun"))
    ups = p.get(u"updates") or []
    if not ups:
        raise ValueError("No updates given.")
    visu = vu_resolve_visu(primary_project, VISU_PATH, writable=True)

    # --- pre-checks and planned diff ---
    plan = []
    seen = set()
    for u in ups:
        e = vu_find_element(visu, u.get(u"element") or u"")
        uid = vu_uid(e)
        if uid in seen:
            raise ValueError("Element '%s' is listed twice." % u.get(u"element"))
        seen.add(uid)
        label = u"%s (%s)" % (u.get(u"element"), uid)
        diffs = []
        for path in vu_prop_order(u.get(u"props") or {}):
            try:
                if path in VU_LAZY_MEMBERS:
                    raise LookupError(path)  # read from the member list
                old = vu_value(e.get_property(path))
            except Exception:
                old = vu_planned_old(e, path, u.get(u"props"))
                if old is _VU_NO_PROP:
                    raise _vu_missing_prop_error(u"%s [%s]" % (label, _to_unicode(e.ReadOnlyElement.TypeName)), path)
            new = u.get(u"props")[path]
            if new is None:
                new = u""
            if isinstance(old, dict):
                raise ValueError("%s: '%s' is a style object and read-only here; use the matching '... variables' property." % (label, path))
            if old != new:
                diffs.append({u"field": path, u"old": old, u"new": new})
            if path == u"Element name" and new:
                for x in vu_elements(visu):
                    if vu_uid(x) != uid and _to_unicode(x.get_property("Element name")) == new:
                        raise ValueError("%s: element name '%s' is already used." % (label, new))
        vu_scale_order(e, u.get(u"props") or {}, [], label)  # refuses start >= end, also in dryRun
        fr = u.get(u"frame")
        if fr:
            if vu_frame_refs(e) is None:
                raise ValueError("%s is not a frame element." % label)
            for ref in fr.get(u"references") or []:
                vu_find_visu_by_name(primary_project, ref)
            cur = vu_frame_json(e) or []
            if fr.get(u"references") is not None and [r[u"visualization"] for r in cur] != list(fr[u"references"]):
                diffs.append({u"field": u"frame.references", u"old": [r[u"visualization"] for r in cur], u"new": fr[u"references"]})
            for k, v in sorted((fr.get(u"params") or {}).items()):
                diffs.append({u"field": u"frame.params." + k, u"old": None, u"new": v})
        remove_plan, removed = None, []
        if u.get(u"removeActions"):
            for r in u[u"removeActions"]:
                vu_enum("InputActionEventType", r.get(u"event") or u"OnMouseClick")
            remove_plan, removed = vu_remove_plan(vu_input_events(e), u[u"removeActions"], label)
            diffs.extend([vu_change_dict(c) for c in vu_remove_changes(removed)])
        for a in u.get(u"addActions") or []:
            vu_enum("InputActionEventType", a.get(u"event") or u"OnMouseClick")
            if a.get(u"type") == u"ChangeShownVisualization" and not a.get(u"visualizationExpression"):
                vu_find_visu_by_name(primary_project, a.get(u"visualization") or u"")
            diffs.append({u"field": u"action." + (a.get(u"event") or u"OnMouseClick"), u"old": None, u"new": a.get(u"type")})
        plan.append((e, u, label, diffs, remove_plan, removed))

    results = []
    backup = None

    def apply_all():
        for e, u, label, diffs, remove_plan, removed in plan:
            applied = diffs
            if not dry and diffs:
                changes = vu_set_props(e, u.get(u"props") or {}, label, visu)
                if u.get(u"frame"):
                    changes += vu_apply_frame(primary_project, visu, e, u[u"frame"], label)
                if remove_plan:
                    e = vu_remove_actions(visu, vu_refetch(visu, e), remove_plan, label)
                    changes += vu_remove_changes(removed)
                for a in u.get(u"addActions") or []:
                    changes.append(vu_add_action(primary_project, visu, e, a, label))
                applied = [vu_change_dict(c) for c in changes]
            results.append({u"uid": vu_uid(e), u"element": u.get(u"element"), u"changes": applied})

    if not dry and any(d for _, _, _, d, _, _ in plan):
        backup = vu_backup(primary_project, visu)
        vu_guarded(primary_project, visu, backup, apply_all)
    else:
        apply_all()
    changed = any(r[u"changes"] for r in results)
    if changed and not dry:
        primary_project.save()
    emit_result({
        u"path": vu_object_path(visu),
        u"dryRun": dry,
        u"saved": changed and not dry,
        u"backup": backup,
        u"updated": results,
        u"compileRecommended": changed and not dry,
    })
    print("SCRIPT_SUCCESS: %d element(s) processed." % len(results))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
