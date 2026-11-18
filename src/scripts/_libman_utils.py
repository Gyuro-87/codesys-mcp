# Library Manager resolution shared by add_library / remove_library.
# A project has one Library Manager per application plus one at the project
# root. Target: '' = Library Manager of the active application; the Library
# Manager itself ('Application/Library Manager'); its owner ('Application');
# or '(project)' for the project-level one.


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
