import sys, scriptengine as script_engine, traceback

LIBRARY_NAME = "{LIBRARY_NAME}"
LIBRARY_MANAGER_PATH = "{LIBRARY_MANAGER_PATH}"  # empty = active application
DRY_RUN = "{DRY_RUN}"  # '1' / '0'

# The reference is matched by its name as list_project_libraries shows it
# ('Util', '#Standard'), its placeholder name, or the resolved title.
# Removal call (0.10.0, not yet live-verified): libman.remove_library(name).
# On a failure the error lists the Library Manager's public members.


def _members(obj):
    try:
        return u", ".join([n for n in dir(obj) if not n.startswith('_')])
    except Exception:
        return u"?"


def _ref_names(ref):
    names = []
    for attr in ('name', 'placeholder_name'):
        try:
            v = getattr(ref, attr)
        except Exception:
            v = None
        if v:
            v = _to_unicode(v)
            names.append(v)
            # 'Util, * (System)' (a reference added by add_library) also matches 'Util'.
            if u',' in v:
                names.append(v.split(u',')[0].strip())
    try:
        res = _to_unicode(getattr(ref, 'effective_resolution') or u'')
        if res:
            names.append(res.split(u',')[0].strip())
    except Exception:
        pass
    return names


try:
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    if not LIBRARY_NAME:
        raise ValueError("Library name empty.")
    lib_manager = lm_resolve(primary_project, LIBRARY_MANAGER_PATH)
    where = _owner_path(lib_manager)
    wanted = _to_unicode(LIBRARY_NAME).strip().lower()
    refs = list(lib_manager.references)
    hits = [r for r in refs if wanted in [n.lower() for n in _ref_names(r)]]
    known = u", ".join([_to_unicode(getattr(r, 'name', u'?')) for r in refs]) or u"(none)"
    if not hits:
        raise ValueError("No reference '%s' in the Library Manager of %s. References: %s" % (LIBRARY_NAME, where, known))
    if len(hits) > 1:
        raise ValueError("'%s' matches %d references in %s (%s); use the exact reference name." % (
            LIBRARY_NAME, len(hits), where, u", ".join([_to_unicode(r.name) for r in hits])))
    ref_name = _to_unicode(hits[0].name)

    if DRY_RUN != '1':
        if not hasattr(lib_manager, 'remove_library'):
            raise RuntimeError("This CODESYS version has no remove_library on the Library Manager (members: %s)." % _members(lib_manager))
        try:
            lib_manager.remove_library(ref_name)
        except Exception as e:
            raise RuntimeError("remove_library('%s') failed: %s. Library Manager members: %s" % (ref_name, e, _members(lib_manager)))
        primary_project.save()

    emit_result({u'libraryManager': where, u'removed': ref_name, u'dryRun': DRY_RUN == '1'})
    print("SCRIPT_SUCCESS: Library reference %s." % ("found (dry run)" if DRY_RUN == '1' else "removed"))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
