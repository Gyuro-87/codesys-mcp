# Helpers for open_project / close_project (0.23.0, spec 2.4): never lose
# unsaved changes, never leave a PLC login behind. Needs ensure_online_connection
# (with_executor). ASCII only.
import os
import scriptengine as script_engine


def ps_norm(path_str):
    return os.path.normcase(os.path.abspath(path_str.strip('"\'')))


def ps_logged_in_apps(project):
    """Names of the applications of `project` that are logged in to a PLC."""
    names = []
    apps = []
    try:
        for child in project.get_children(True):
            try:
                if getattr(child, 'is_application', False):
                    apps.append(child)
            except Exception:
                pass
    except Exception:
        pass
    for app in apps:
        try:
            oa = with_executor(script_engine.online.create_online_application, app)
            if oa is not None and bool(with_executor(lambda: oa.is_logged_in)):
                names.append(app.get_name())
        except Exception as e:
            print("DEBUG: login check of %s: %s" % (app.get_name(), e))
    return names


def ps_release(project, unsaved):
    """Check that `project` may be closed; save it first when asked.

    Returns 'saved', 'discarded' or 'clean'. Raises with a clear message when
    it has unsaved changes and `unsaved` is empty, or when it is logged in.
    """
    path = project.path
    logged = ps_logged_in_apps(project)
    if logged:
        raise RuntimeError(
            "PROJECT_LOGGED_IN: '%s' is logged in to a PLC (application %s). Call disconnect_from_device first; "
            "nothing was closed." % (path, ', '.join(logged)))
    try:
        dirty = bool(project.dirty)
    except Exception:
        dirty = True
    if not dirty:
        return 'clean'
    if unsaved == 'save':
        project.save()
        return 'saved'
    if unsaved == 'discard':
        return 'discarded'
    raise RuntimeError(
        "PROJECT_UNSAVED: '%s' has unsaved changes. Call again with unsaved: 'save' (save, then close) or "
        "'discard' (close without saving); nothing was closed." % path)


def ps_open(path_str):
    update_mode = script_engine.VersionUpdateFlags.NoUpdates | script_engine.VersionUpdateFlags.SilentMode
    proj = script_engine.projects.open(path_str, update_flags=update_mode)
    primary = script_engine.projects.primary
    if proj is None or primary is None or ps_norm(primary.path) != ps_norm(path_str):
        raise RuntimeError("'%s' did not become the open project." % path_str)
    return primary
