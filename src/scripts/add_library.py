import sys, scriptengine as script_engine, os, traceback

LIBRARY_NAME = "{LIBRARY_NAME}"
LIBRARY_MANAGER_PATH = "{LIBRARY_MANAGER_PATH}"  # empty = active application

# A project has one Library Manager per application plus one at the project
# root (list_project_libraries shows all). Default target: the Library
# Manager of the active application. LIBRARY_MANAGER_PATH may name the
# Library Manager itself ('Application/Library Manager'), its owner
# ('Application') or '(project)' for the project-level one.
# API (SP20 P5 stub ScriptLibManObject.pyi): libman.add_library(name).


try:
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    if not LIBRARY_NAME:
        raise ValueError("Library name empty.")
    lib_manager = lm_resolve(primary_project, LIBRARY_MANAGER_PATH)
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
