import sys
import scriptengine as script_engine
import os
import time
import traceback

# --- Function to ensure the correct project is open ---
# 0.23.0 (spec 2.4): never switches projects. With another project open it
# fails at once and points to open_project, which checks for unsaved changes
# and PLC logins first. With no project open it opens the requested one.
RETRY_DELAY = 2.0

def clean_path(path_str):
    return path_str.strip('"\'')

def ensure_project_open(target_project_path):
    path_to_use = clean_path(target_project_path)
    normalized_target_path = os.path.normcase(os.path.abspath(path_to_use))

    primary_project = script_engine.projects.primary
    if primary_project is not None:
        current = os.path.normcase(os.path.abspath(primary_project.path))
        if current == normalized_target_path:
            return primary_project
        raise RuntimeError(
            "PROJECT_MISMATCH: the open project is '%s', the call asked for '%s'. Nothing was changed; "
            "this tool never switches projects. Use open_project to switch." % (primary_project.path, path_to_use))

    if not os.path.isfile(path_to_use):
        raise RuntimeError("Project file not found: %s" % path_to_use)

    update_mode = script_engine.VersionUpdateFlags.NoUpdates | script_engine.VersionUpdateFlags.SilentMode
    last_error = None
    for attempt in range(2):
        try:
            script_engine.projects.open(path_to_use, update_flags=update_mode)
            opened = script_engine.projects.primary
            if opened is not None and os.path.normcase(os.path.abspath(opened.path)) == normalized_target_path:
                return opened
            last_error = RuntimeError("another project became primary")
        except Exception as open_err:
            last_error = open_err
            print("WARN: opening %s failed (attempt %d): %s" % (path_to_use, attempt + 1, open_err))
        time.sleep(RETRY_DELAY)
    raise RuntimeError("Could not open project '%s': %s: %s" % (path_to_use, type(last_error).__name__, last_error))
# --- End of function ---

# Placeholder for the project file path (must be set in scripts using this snippet)
PROJECT_FILE_PATH = "{PROJECT_FILE_PATH}"
