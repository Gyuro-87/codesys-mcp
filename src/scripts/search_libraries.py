import sys, scriptengine as script_engine, traceback

# search_libraries. Payload (base64 utf-8 JSON): query, scope ('referenced' |
# 'installed'), kind ('library' | 'element' | 'both'), includeHidden, limit.
# referenced: language-model contexts of the open project (direct references
# and their dependencies). installed: librarymanager list (+ the global
# library browser for element names, ~6 s). Matching: case-insensitive
# substring; ranking and the result limit are applied on the TS side.

PAYLOAD_B64 = "{PAYLOAD_B64}"

try:
    p = pt_decode_payload(PAYLOAD_B64)
    q = _to_unicode(p.get(u'query') or u'').strip().lower()
    scope = p.get(u'scope') or u'referenced'
    kind = p.get(u'kind') or u'both'
    hidden_ok = bool(p.get(u'includeHidden'))
    limit = int(p.get(u'limit') or 2000)
    if not q:
        raise ValueError("query is empty.")
    libraries, elements = [], []

    if scope == u'referenced':
        primary_project = require_project_open(PROJECT_FILE_PATH)
        direct = lb_direct_references(primary_project)
        for cx in lb_contexts():
            path = _to_unicode(cx.LibraryPath)
            ns = _to_unicode(getattr(cx, 'Namespace', u'') or u'')
            if kind != u'element' and (q in path.lower() or q in ns.lower()):
                libraries.append({u'library': path, u'namespace': ns, u'direct': path.lower() in direct})
            if kind == u'library':
                continue
            for sig in lb_signatures(cx):
                if len(elements) >= limit:
                    break
                try:
                    name = _to_unicode(getattr(sig, 'OrgName', None) or sig.Name)
                except Exception:
                    continue
                if q not in name.lower():
                    continue
                info = lb_sig_info(sig)
                if info[u'hidden'] and not hidden_ok:
                    continue
                info[u'namespace'] = ns
                elements.append(info)
    else:
        if kind != u'element':
            for lib in list(script_engine.librarymanager.get_all_libraries(False)):
                title = _to_unicode(lib.title)
                ns = _to_unicode(getattr(lib, 'default_namespace', u'') or u'')
                if q in title.lower() or q in ns.lower():
                    libraries.append({u'library': _to_unicode(lib.displayname), u'namespace': ns,
                                      u'company': _to_unicode(lib.company)})
        if kind != u'library':
            for blib in lb_browser_libraries():
                for e in lb_browser_elements(blib, []):
                    if len(elements) >= limit:
                        break
                    if q in e[u'name'].lower():
                        e[u'library'] = _to_unicode(blib.Name)
                        del e[u'comment']
                        elements.append(e)

    emit_result({u'scope': scope, u'query': q, u'libraries': libraries, u'elements': elements,
                 u'truncated': len(elements) >= limit})
    print("SCRIPT_SUCCESS: %d library / %d element hit(s)." % (len(libraries), len(elements)))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
