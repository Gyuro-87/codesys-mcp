import sys, scriptengine as script_engine, os, traceback

LIBRARY_NAME = "{LIBRARY_NAME}"
LIBRARY_MANAGER_PATH = "{LIBRARY_MANAGER_PATH}"  # empty = active application

# A project has one Library Manager per application plus one at the project
# root (list_project_libraries shows all). Default target: the Library
# Manager of the active application. LIBRARY_MANAGER_PATH may name the
# Library Manager itself ('Application/Library Manager'), its owner
# ('Application') or '(project)' for the project-level one.
# API (SP20 P5 stub ScriptLibManObject.pyi): libman.add_library(name).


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


try:
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    if not LIBRARY_NAME:
        raise ValueError("Library name empty.")
    available = u", ".join([_owner_path(m) for m in _all_managers(primary_project)]) or u"(none)"

    target = LIBRARY_MANAGER_PATH.replace("\\", "/").strip("/")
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

    where = _owner_path(lib_manager)
    try:
        lib_manager.add_library(LIBRARY_NAME)
    except Exception as e:
        raise RuntimeError(
            "add_library('%s') in the Library Manager of %s failed: %s. The library is likely not "
            "installed, or the name needs the fully-qualified form (e.g. 'Standard, * (System)' or "
            "'Util, 3.5.16.0 (3S - Smart Software Solutions GmbH)')." % (LIBRARY_NAME, where, e))

    primary_project.save()
    print("Library Manager: %s" % where)
    print("Library Added: %s" % LIBRARY_NAME)
    print("SCRIPT_SUCCESS: Library added successfully.")
    sys.exit(0)
except Exception as e:
    detailed_error = traceback.format_exc()
    error_message = "Error adding library '%s' to project '%s': %s\n%s" % (LIBRARY_NAME, PROJECT_FILE_PATH, e, detailed_error)
    print(error_message)
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
