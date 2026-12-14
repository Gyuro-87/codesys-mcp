# Library Manager resolution shared by add_library / remove_library; reference
# reader shared by list_project_libraries / mirror_collect.
# A project has one Library Manager per application plus one at the project
# root. Target: '' = Library Manager of the active application; the Library
# Manager itself ('Application/Library Manager'); its owner ('Application');
# or '(project)' for the project-level one.

import re as _lm_re

_LM_RESOLUTION_RE = _lm_re.compile(r'^(.*), (\S+) \((.*)\)$')


def _lm_attr(obj, name):
    try:
        return getattr(obj, name)
    except Exception:
        return None


def lm_describe_reference(ref, owner):
    resolution = _lm_attr(ref, 'effective_resolution')
    resolution = _to_unicode(resolution) if resolution is not None else None
    entry = {
        u'library_manager': owner or u'(project)',
        u'name': _to_unicode(_lm_attr(ref, 'name') or u'?'),
        u'namespace': _to_unicode(_lm_attr(ref, 'namespace')) if _lm_attr(ref, 'namespace') is not None else None,
        u'resolution': resolution,
        u'placeholder': bool(_lm_attr(ref, 'is_placeholder')),
        u'redirected': bool(_lm_attr(ref, 'is_redirected')),
        u'optional': bool(_lm_attr(ref, 'optional')),
    }
    if entry[u'placeholder'] and _lm_attr(ref, 'placeholder_name'):
        entry[u'placeholder_name'] = _to_unicode(ref.placeholder_name)
    # "Title, 3.5.17.0 (Company)" - the resolved library behind a placeholder.
    m = _LM_RESOLUTION_RE.match(resolution or u'')
    if m:
        entry[u'title'] = m.group(1)
        entry[u'version'] = m.group(2)
        entry[u'company'] = m.group(3)
    return entry


def _libman_of(owner):
    for c in owner.get_children(False):
        if getattr(c, 'is_libman', False):
            return c
    return None


def _owner_path(lm):
    parts = []
    cur = getattr(lm, 'parent', None)
    while cur is not None and hasattr(cur, 'get_name') and not getattr(cur, 'is_root', False):
        parts.append(_to_unicode(cur.get_name()))
        cur = getattr(cur, 'parent', None)
    parts.reverse()
    return u'/'.join(parts) or u'(project)'


def _all_managers(project):
    return [o for o in project.get_children(True) if getattr(o, 'is_libman', False)]


def lm_resolve(primary_project, target_path):
    available = u", ".join([_owner_path(m) for m in _all_managers(primary_project)]) or u"(none)"

    target = (target_path or "").replace("\\", "/").strip("/")
    if not target:
        app = getattr(primary_project, 'active_application', None)
        if app is None:
            raise RuntimeError("No active application; pass libraryManagerPath. Library Managers: %s" % available)
        lib_manager = _libman_of(app)
        if lib_manager is None:
            raise RuntimeError("The active application '%s' has no Library Manager. Library Managers: %s" % (app.get_name(), available))
    elif target.lower() == '(project)':
        lib_manager = _libman_of(primary_project)
        if lib_manager is None:
            raise RuntimeError("The project has no project-level Library Manager. Library Managers: %s" % available)
    else:
        obj = find_object_by_path_robust(primary_project, target, "library manager")
        if obj is None:
            raise ValueError("'%s' not found. Library Managers: %s" % (target, available))
        lib_manager = obj if getattr(obj, 'is_libman', False) else _libman_of(obj)
        if lib_manager is None:
            raise ValueError("'%s' is not a Library Manager and has none. Library Managers: %s" % (target, available))

    return lib_manager
