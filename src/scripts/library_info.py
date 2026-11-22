import sys, scriptengine as script_engine, traceback

# get_library_info. Payload (base64 utf-8 JSON): libraryName, element,
# includeHidden. A library loaded for the open project is read from the
# language model (full signatures, documentation comments, variables); any
# other installed library from the global library browser (element names and
# comments only, ~6 s).

PAYLOAD_B64 = "{PAYLOAD_B64}"

try:
    primary_project = require_project_open(PROJECT_FILE_PATH)
    p = pt_decode_payload(PAYLOAD_B64)
    lib_q = _to_unicode(p.get(u'libraryName') or u'').strip()
    elem_q = _to_unicode(p.get(u'element') or u'').strip()
    hidden_ok = bool(p.get(u'includeHidden'))
    if not lib_q:
        raise ValueError("libraryName is empty.")

    ctx = None
    for cx in lb_contexts():
        if lb_match_library(lib_q, cx.LibraryPath, getattr(cx, 'Namespace', u'')):
            ctx = cx
            break

    if ctx is not None:
        path = _to_unicode(ctx.LibraryPath)
        ns = _to_unicode(getattr(ctx, 'Namespace', u'') or u'')
        sigs = lb_signatures(ctx)
        if elem_q:
            hits = [s for s in sigs if _to_unicode(getattr(s, 'OrgName', None) or s.Name).lower() == elem_q.lower()]
            if not hits:
                raise ValueError("'%s' is not in %s. Use get_library_info without element for the list." % (elem_q, path))
            emit_result({u'source': u'language model', u'library': path, u'namespace': ns, u'element': lb_sig_info(hits[0], True)})
        else:
            items = [lb_sig_info(s) for s in sigs]
            items = [i for i in items if hidden_ok or not i[u'hidden']]
            emit_result({u'source': u'language model', u'library': path, u'namespace': ns, u'elements': items})
        print("SCRIPT_SUCCESS: %s read from the language model." % path)
        sys.exit(0)

    # Not loaded for this project: global library browser (names and comments only).
    q = lib_q.lower()
    blib = None
    for b in lb_browser_libraries():
        name = _to_unicode(b.Name)
        if name.lower() == q or lb_title(name).lower() == q:
            blib = b
            break
    if blib is None:
        raise ValueError("Library '%s' is neither referenced by the project nor installed (newest versions searched). "
                         "Use search_libraries to find its exact name." % lib_q)
    elems = lb_browser_elements(blib, [])
    if elem_q:
        hits = [e for e in elems if e[u'name'].lower() == elem_q.lower()]
        if not hits:
            raise ValueError("'%s' is not in %s." % (elem_q, _to_unicode(blib.Name)))
        emit_result({u'source': u'library browser', u'library': _to_unicode(blib.Name), u'element': hits[0]})
    else:
        for e in elems:
            del e[u'comment']
        emit_result({u'source': u'library browser', u'library': _to_unicode(blib.Name), u'elements': elems})
    print("SCRIPT_SUCCESS: %s read from the library browser." % _to_unicode(blib.Name))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
