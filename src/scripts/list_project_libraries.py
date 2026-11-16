import sys, scriptengine as script_engine, os, traceback, json, re

# Library references are NOT child objects of a Library Manager:
# get_children() on it returns nothing. They live in its `references`
# property (ScriptLibManObject; one entry per reference with name,
# namespace, is_placeholder, effective_resolution, ...). A project can hold
# several Library Managers: one per application (e.g.
# Device/Plc Logic/Application/Library Manager in a CODESYS Control Win V3
# x64 project) and one at the project root (POU pool). All are listed.

_RESOLUTION_RE = re.compile(r'^(.*), (\S+) \((.*)\)$')


def _owner_path(obj):
    """Slash path of the object that holds `obj`, or '' for the project root."""
    parts = []
    cur = getattr(obj, 'parent', None)
    while cur is not None:
        if not hasattr(cur, 'get_name') or getattr(cur, 'is_root', False):
            break
        try:
            parts.append(cur.get_name())
        except Exception:
            break
        cur = getattr(cur, 'parent', None)
    parts.reverse()
    return u'/'.join([_to_unicode(p) for p in parts])


def _attr(obj, name):
    try:
        return getattr(obj, name)
    except Exception:
        return None


def _describe_reference(ref, owner):
    resolution = _attr(ref, 'effective_resolution')
    resolution = _to_unicode(resolution) if resolution is not None else None
    entry = {
        u'library_manager': owner or u'(project)',
        u'name': _to_unicode(_attr(ref, 'name') or u'?'),
        u'namespace': _to_unicode(_attr(ref, 'namespace')) if _attr(ref, 'namespace') is not None else None,
        u'resolution': resolution,
        u'placeholder': bool(_attr(ref, 'is_placeholder')),
        u'redirected': bool(_attr(ref, 'is_redirected')),
        u'optional': bool(_attr(ref, 'optional')),
    }
    if entry[u'placeholder'] and _attr(ref, 'placeholder_name'):
        entry[u'placeholder_name'] = _to_unicode(ref.placeholder_name)
    # "Title, 3.5.17.0 (Company)" - the resolved library behind a placeholder.
    m = _RESOLUTION_RE.match(resolution or u'')
    if m:
        entry[u'title'] = m.group(1)
        entry[u'version'] = m.group(2)
        entry[u'company'] = m.group(3)
    return entry


try:
    print("DEBUG: list_project_libraries script: Project='%s'" % PROJECT_FILE_PATH)
    primary_project = ensure_project_open(PROJECT_FILE_PATH)

    managers = []
    for obj in primary_project.get_children(True):
        if _attr(obj, 'is_libman'):
            managers.append(obj)
    print("DEBUG: %d Library Manager object(s) found" % len(managers))

    libraries = []
    for lm in managers:
        owner = _owner_path(lm)
        refs = _attr(lm, 'references')
        if refs is None:
            print("WARN: Library Manager under '%s' has no 'references' property" % owner)
            continue
        count = 0
        for ref in refs:
            libraries.append(_describe_reference(ref, owner))
            count += 1
        print("DEBUG: Library Manager '%s': %d reference(s)" % (owner or '(project)', count))

    libs_json = json.dumps({u'managers': len(managers), u'libraries': libraries},
                           ensure_ascii=False, default=_json_default)
    if isinstance(libs_json, unicode):
        libs_json = libs_json.encode('utf-8')
    sys.stdout.write("### LIBRARIES_START ###\n")
    sys.stdout.write(libs_json)
    sys.stdout.write("\n### LIBRARIES_END ###\n")
    sys.stdout.flush()
    print("Library Count: %d" % len(libraries))
    print("SCRIPT_SUCCESS: Project libraries listed.")
    sys.exit(0)
except Exception as e:
    detailed_error = traceback.format_exc()
    error_message = "Error listing libraries for project %s: %s\n%s" % (PROJECT_FILE_PATH, e, detailed_error)
    print(error_message)
    print("SCRIPT_ERROR: %s" % error_message)
    sys.exit(1)
