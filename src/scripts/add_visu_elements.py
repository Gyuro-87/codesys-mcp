import sys, scriptengine as script_engine, traceback

VISU_PATH = "{VISU_PATH}"
PAYLOAD_B64 = "{PAYLOAD_B64}"
TEMPLATE_FILE = "{TEMPLATE_FILE}"

# Payload (built and validated by src/visu.ts):
#   elements: [{
#     kind: "builtin" | "template",
#     enumName?: VisualElementType name   (builtin)
#     templateTypeName?: CODESYS TypeName (template)
#     templateName?: element name in the template file (named templates)
#     label: str                          (for messages)
#     props: {path: value}                (incl. 'Element name', 'Position.X', ...)
#     frame?: {references: [visu], params: {param: expr}}
#     actions?: [{event, type, ...}]
#   }]
#   dryRun: bool

try:
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    p = vu_decode_payload(PAYLOAD_B64)
    dry = bool(p.get(u"dryRun"))
    specs = p.get(u"elements") or []
    if not specs:
        raise ValueError("No elements given.")
    visu = vu_resolve_visu(primary_project, VISU_PATH, writable=True)

    # --- pre-checks (nothing is written before all of them pass) ---
    existing_names = set([_to_unicode(e.get_property("Element name")) for e in vu_elements(visu)])
    new_names = set()
    for s in specs:
        label = s.get(u"label") or u"element"
        kind = s.get(u"kind")
        if kind == u"builtin":
            vu_enum("VisualElementType", s.get(u"enumName"))
        elif kind != u"template":
            raise ValueError("%s: unknown kind '%s'." % (label, kind))
        nm = (s.get(u"props") or {}).get(u"Element name")
        if nm:
            if nm in existing_names or nm in new_names:
                raise ValueError("%s: element name '%s' is already used in '%s'." % (label, nm, visu.get_name()))
            new_names.add(nm)
        fr = s.get(u"frame")
        if fr:
            for ref in fr.get(u"references") or []:
                vu_find_visu_by_name(primary_project, ref)
                if ref == visu.get_name():
                    raise ValueError("%s: a frame cannot reference its own visualization." % label)
        for a in s.get(u"actions") or []:
            vu_enum("InputActionEventType", a.get(u"event") or u"OnMouseClick")
            if a.get(u"type") == u"ChangeShownVisualization" and not a.get(u"visualizationExpression"):
                vu_find_visu_by_name(primary_project, a.get(u"visualization") or u"")

    added = []
    backup = None
    def apply_all():
        for s in specs:
            label = s.get(u"label") or u"element"
            if s[u"kind"] == u"builtin":
                e = visu.visual_element_list.add_element(vu_enum("VisualElementType", s[u"enumName"]))
            else:
                e = vu_template_copy(primary_project, visu, s[u"templateTypeName"], TEMPLATE_FILE, s.get(u"templateName"))
            props = dict(s.get(u"props") or {})
            if not props.get(u"Element name") and s[u"kind"] == u"template":
                base = _to_unicode(e.ReadOnlyElement.ElementName) or u"Element"
                props[u"Element name"] = vu_unique_name(visu, base)
            label = u"%s (%s)" % (label, vu_uid(e))
            changes = vu_set_props(e, props, label, visu)
            if s.get(u"frame"):
                changes += vu_apply_frame(primary_project, visu, e, s[u"frame"], label)
            for a in s.get(u"actions") or []:
                changes.append(vu_add_action(primary_project, visu, e, a, label))
            idx = [vu_uid(x) for x in vu_elements(visu)].index(vu_uid(e))
            added.append({
                u"uid": vu_uid(e),
                u"label": s.get(u"label"),
                u"name": vu_value(e.get_property("Element name")),
                u"changes": [{u"field": c[0], u"old": c[1], u"new": c[2]} for c in changes],
                u"index": idx,
            })

    if not dry:
        backup = vu_backup(primary_project, visu)
        vu_guarded(primary_project, visu, backup, apply_all)
        primary_project.save()
    else:
        for s in specs:
            added.append({u"uid": None, u"label": s.get(u"label"), u"name": (s.get(u"props") or {}).get(u"Element name"),
                          u"changes": [{u"field": k, u"old": None, u"new": v} for k, v in sorted((s.get(u"props") or {}).items())],
                          u"index": None})

    emit_result({
        u"path": vu_object_path(visu),
        u"dryRun": dry,
        u"saved": not dry,
        u"backup": backup,
        u"added": added,
        u"compileRecommended": not dry,
    })
    print("SCRIPT_SUCCESS: %d element(s) %s." % (len(specs), "planned" if dry else "added"))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
