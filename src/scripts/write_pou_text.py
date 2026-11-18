import sys, scriptengine as script_engine, traceback

# Write phase of replace_in_pou. Payload (base64 utf-8 JSON):
#   {"path": "...", "sections": {"declaration": {"text": "...", "expectedHash": "..."},
#                                "implementation": {...}}}
# Every listed section is checked against its expectedHash first; only if all
# match are they written (textual_x.replace(text), as set_pou_code does) and
# the project saved. A mismatch means the text changed since the read (an IDE
# edit, another tool call): nothing is written.

PAYLOAD_B64 = "{PAYLOAD_B64}"

try:
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    p = pt_decode_payload(PAYLOAD_B64)
    path = p.get(u'path') or u''
    sections = p.get(u'sections') or {}
    if not path or not sections:
        raise ValueError("Payload needs path and sections.")
    target = find_object_by_path_robust(primary_project, path, "target object")
    if target is None:
        raise ValueError("Object not found: %s" % path)

    plan = []
    for name in PT_SECTIONS:
        if name not in sections:
            continue
        req = sections[name]
        doc = pt_doc(target, name)
        if doc is None:
            raise ValueError("'%s' has no textual %s." % (path, name))
        current = _to_unicode(doc.text) if doc.text else u''
        if pt_hash(current) != req.get(u'expectedHash'):
            raise RuntimeError(
                "The %s of '%s' changed since it was read (IDE edit or another tool call); "
                "nothing written. Read it again and redo the edit." % (name, path))
        plan.append((name, doc, req.get(u'text') or u''))

    written = []
    for name, doc, text in plan:
        doc.replace(text)
        written.append(name)
    if written:
        primary_project.save()

    emit_result({u'path': path, u'written': written, u'saved': bool(written)})
    print("SCRIPT_SUCCESS: %d section(s) written." % len(written))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
